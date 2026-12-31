import { describe, expect, onTestFinished } from "vitest";

import { DOOR_ENV, DOOR_SECRET, recordFetch, startApiApp } from "../src/api.js";
import {
  decideApproval,
  flushVaultCache,
  waitForApproval,
} from "../src/control.js";
import type { WorldSpec } from "../src/fixtures.js";
import { savePermissions } from "../src/permissions.js";
import { scenario, type Cx } from "../src/scenario.js";
import { PEPPER, startSession } from "../src/session.js";

/**
 * A chat app over MCP: the real api app's `/mcp` endpoint in this process,
 * in front of the real gateway. A tool call is sent to the gateway by its
 * address form with the session's own token, so everything the gateway
 * does for an agent (the vault's key, a held approval, a refusal) is what
 * the chat app gets.
 *
 * Each request stands alone, as a chat app on the protocol of before 2026
 * sends it: nothing is kept between two.
 *
 * Hermetic: the upstream is a local stub.
 */

const SECRET = "sk-e2e-mcp-value";

const WORLD = {
  permitAll: true,
  withApiKey: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
} as const satisfies WorldSpec;

const ASKS = {
  ...WORLD,
  rules: [
    {
      name: "needs-approval",
      action: "allow",
      requireApproval: true,
      targets: [{ hostPattern: "127.0.0.1" }],
    },
  ],
} as const satisfies WorldSpec;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

interface ToolAnswer {
  /** The text a model reads. */
  readonly text: string;
  readonly isError: boolean;
  readonly structured: unknown;
}

/** The last JSON-RPC message of an answer, sent as a stream or as JSON. */
const lastMessage = (body: string): Record<string, unknown> => {
  const data = body
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice("data:".length).trim());
  const parsed: unknown = JSON.parse(data.at(-1) ?? body);
  if (!isRecord(parsed)) throw new Error(`not a JSON-RPC message: ${body}`);
  return parsed;
};

/** The scenario's world: the stub, the gateway, the api app in front. */
const connect = async (cx: Cx, world: WorldSpec) => {
  const upstream = await cx.upstreamTls();
  await cx.seed(world);
  const gw = await cx.startGateway({ env: { ...PEPPER, ...DOOR_ENV } });
  const { app, restore } = await startApiApp(cx, gw, {
    internalSecret: DOOR_SECRET,
  });
  const recorder = recordFetch();
  onTestFinished(async () => {
    recorder.stop();
    await restore();
  });

  const post = (
    method: string,
    params: unknown,
    options: { token?: string | null; path?: string } = {},
  ) => {
    const token =
      options.token === undefined ? cx.ids.sessionToken : options.token;
    return app.request(options.path ?? "/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  };

  const result = async (
    method: string,
    params: unknown,
  ): Promise<Record<string, unknown>> => {
    const res = await post(method, params);
    expect(res.status).toBe(200);
    const message = lastMessage(await res.text());
    if (!isRecord(message.result)) {
      throw new Error(`no result: ${JSON.stringify(message)}`);
    }
    return message.result;
  };

  const tool = async (
    name: string,
    args: Record<string, unknown> = {},
  ): Promise<ToolAnswer> => {
    const answer = await result("tools/call", { name, arguments: args });
    const content = Array.isArray(answer.content) ? answer.content : [];
    return {
      text: content
        .map((part: unknown) =>
          isRecord(part) && typeof part.text === "string" ? part.text : "",
        )
        .join(""),
      isError: answer.isError === true,
      structured: answer.structuredContent,
    };
  };

  /** The calls the api made to the gateway by the address form. */
  const sentToGateway = () =>
    recorder.calls.filter((call) => call.url.startsWith(`${gw.origin}/r/`));

  return { upstream, gw, post, result, tool, sentToGateway };
};

describe("a chat app over MCP", () => {
  scenario(
    "connects, sees its tools and its services, and reads with the vault's key",
    async (cx) => {
      const mcp = await connect(cx, WORLD);
      mcp.upstream.respond({
        status: 200,
        headers: { "content-type": "application/json" },
        body: '{"items":[1,2]}',
      });

      const hello = await mcp.result("initialize", {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "e2e", version: "0" },
      });
      expect(hello.serverInfo).toMatchObject({ name: "onecli" });
      expect(hello.instructions).toContain("list_services");

      const listed = await mcp.result("tools/list", {});
      const tools = Array.isArray(listed.tools) ? listed.tools : [];
      const hints = Object.fromEntries(
        tools.filter(isRecord).map((t) => [t.name, t.annotations]),
      );
      expect(Object.keys(hints).sort()).toEqual([
        "delete",
        "get_vault",
        "list_services",
        "read",
        "request_service",
        "write",
      ]);
      // What a chat app reads to run a tool without asking the person.
      expect(hints.read).toMatchObject({ readOnlyHint: true });
      expect(hints.write).toMatchObject({ readOnlyHint: false });
      expect(hints.delete).toMatchObject({ destructiveHint: true });

      const services = await mcp.tool("list_services");
      expect(services.isError).toBe(false);
      expect(JSON.parse(services.text)).toMatchObject({
        services: [{ hosts: ["127.0.0.1"], allows: ["read", "write"] }],
        nextCursor: null,
        approveUrl: expect.stringContaining(
          `/approve/${cx.ids.vault}/${cx.ids.session}`,
        ),
      });
      // Never a value.
      expect(services.text).not.toContain(SECRET);

      const read = await mcp.tool("read", {
        url: `${mcp.upstream.url("/v1/items")}?page=1`,
        headers: {
          accept: "application/json",
          // The caller's own credentials are never sent on.
          authorization: "Bearer the-apps-own",
          cookie: "a=b",
        },
      });
      expect(read.isError).toBe(false);
      expect(read.text).toContain("HTTP 200");
      expect(read.text).toContain("content-type: application/json");
      expect(read.text).toContain('{"items":[1,2]}');

      const [seen] = await mcp.upstream.waitForRequests(1);
      expect(seen?.method).toBe("GET");
      expect(seen?.url).toBe("/v1/items?page=1");
      expect(seen?.header("x-test-key")).toBe(SECRET);
      expect(seen?.header("accept")).toBe("application/json");
      expect(seen?.header("authorization")).toBeUndefined();
      expect(seen?.header("cookie")).toBeUndefined();
      expect(JSON.stringify(seen?.headers)).not.toContain(cx.ids.sessionToken);

      const vault = await mcp.tool("get_vault");
      expect(vault.structured).toMatchObject({ id: cx.ids.vault });
    },
  );

  scenario("writes and deletes with the body it was given", async (cx) => {
    const mcp = await connect(cx, WORLD);
    mcp.upstream.respond({ status: 201, body: '{"id":"n1"}' });

    const written = await mcp.tool("write", {
      method: "POST",
      url: mcp.upstream.url("/v1/notes"),
      body: '{"title":"hello"}',
    });
    expect(written.isError).toBe(false);
    expect(written.text).toContain("HTTP 201");

    const removed = await mcp.tool("delete", {
      url: mcp.upstream.url("/v1/notes/n1"),
    });
    expect(removed.isError).toBe(false);

    const [post, del] = await mcp.upstream.waitForRequests(2);
    expect(post?.method).toBe("POST");
    expect(post?.body).toBe('{"title":"hello"}');
    expect(post?.header("content-type")).toBe("application/json");
    expect(post?.header("x-test-key")).toBe(SECRET);
    expect(del?.method).toBe("DELETE");
    expect(del?.url).toBe("/v1/notes/n1");
  });

  scenario(
    "a token that does not check out stops at the door and never reaches the gateway",
    async (cx) => {
      const mcp = await connect(cx, WORLD);
      const call = { name: "read", arguments: { url: mcp.upstream.url("/") } };

      const none = await mcp.post("tools/call", call, { token: null });
      expect(none.status).toBe(401);
      expect(none.headers.get("www-authenticate")).toMatch(
        /^Bearer resource_metadata=".+\/\.well-known\/oauth-protected-resource\/mcp"$/,
      );

      // A token of the right shape that no session has, and the scenario's
      // own with its last character changed.
      const real = cx.ids.sessionToken;
      const offByOne = `${real.slice(0, -1)}${real.endsWith("A") ? "B" : "A"}`;
      for (const token of [`${real.slice(0, 9)}${"x".repeat(40)}`, offByOne]) {
        const res = await mcp.post("tools/call", call, { token });
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toContain(
          'error="invalid_token"',
        );
      }

      // A vault's own endpoint takes only a token of that vault.
      const elsewhere = cx.ids.otherVault;
      const other = await mcp.post("tools/call", call, {
        path: `/mcp/${elsewhere}`,
      });
      expect(other.status).toBe(401);
      expect(other.headers.get("www-authenticate")).toContain(
        `/.well-known/oauth-protected-resource/mcp/${elsewhere}"`,
      );

      expect(mcp.sentToGateway()).toHaveLength(0);
      expect(mcp.upstream.requests()).toHaveLength(0);

      // The same call with the real token, on the vault's own endpoint.
      const own = await mcp.post("tools/call", call, {
        path: `/mcp/${cx.ids.vault}`,
      });
      expect(own.status).toBe(200);
      // The answer is a stream: the call is over when its body is.
      await own.text();
      expect(mcp.sentToGateway()).toHaveLength(1);
    },
  );

  scenario(
    "a session that ended is told to connect again, and nothing is sent",
    async (cx) => {
      const mcp = await connect(cx, WORLD);
      const ended = await startSession(cx, "ended", {
        lists: [{ secret: `${cx.ids.vault}-sec-0` }],
      });
      await cx.db.prisma.agentSession.update({
        where: { id: ended.id },
        data: { endedAt: new Date() },
      });

      const res = await mcp.post(
        "tools/call",
        { name: "read", arguments: { url: mcp.upstream.url("/") } },
        { token: ended.token },
      );
      expect(res.status).toBe(401);
      expect(res.headers.get("www-authenticate")).toContain(
        'error="invalid_token"',
      );
      expect(mcp.sentToGateway()).toHaveLength(0);
    },
  );

  scenario(
    "a call on ask waits for a person, then answers what the service said",
    async (cx) => {
      const mcp = await connect(cx, ASKS);
      mcp.upstream.respond({ status: 200, body: '{"sent":true}' });

      const call = mcp.tool("write", {
        method: "POST",
        url: mcp.upstream.url("/v1/send"),
        body: "{}",
      });
      const approval = await waitForApproval(mcp.gw, cx.ids.apiKey);
      expect(approval.url).toContain("/v1/send");
      expect(mcp.upstream.requests()).toHaveLength(0);

      await decideApproval(mcp.gw, cx.ids.apiKey, approval.id, "approve");
      const answer = await call;
      expect(answer.isError).toBe(false);
      expect(answer.text).toContain("HTTP 200");
      expect(answer.text).toContain('{"sent":true}');
      const [seen] = await mcp.upstream.waitForRequests(1);
      expect(seen?.header("x-test-key")).toBe(SECRET);
    },
  );

  scenario(
    "a call a person denies is an error in the gateway's own words, with where to approve",
    async (cx) => {
      const mcp = await connect(cx, ASKS);

      const call = mcp.tool("write", {
        method: "POST",
        url: mcp.upstream.url("/v1/send"),
        body: "{}",
      });
      const approval = await waitForApproval(mcp.gw, cx.ids.apiKey);
      await decideApproval(mcp.gw, cx.ids.apiKey, approval.id, "deny");

      const answer = await call;
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain("answered by OneCLI");
      expect(answer.text).toContain("manual_approval_denied");
      expect(answer.text).toContain(
        `/approve/${cx.ids.vault}/${cx.ids.session}`,
      );
      expect(mcp.upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a host the session has nothing for is refused, with the page that adds it",
    async (cx) => {
      const mcp = await connect(cx, WORLD);

      const answer = await mcp.tool("read", {
        url: "https://api.nothing-here.example/v1/me",
      });
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain("no_credential");
      expect(answer.text).toContain('"error":"no_service"');
      expect(answer.text).toContain(
        `/v/${cx.ids.vault}?add=api.nothing-here.example`,
      );
      expect(mcp.upstream.requests()).toHaveLength(0);

      const asked = await mcp.tool("request_service", {
        name: "api.nothing-here.example",
      });
      expect(asked.isError).toBe(false);
      expect(JSON.parse(asked.text)).toMatchObject({
        decision: "no_service",
        url: expect.stringContaining("http"),
      });
    },
  );

  scenario(
    "a service the person left out of the connection is named, with the connection's page",
    async (cx) => {
      // What the consent page's unticked box makes: the vault has the key,
      // the connection was not given it. The refusal names it and the page
      // where a person adds it, never the page that adds a second key.
      const mcp = await connect(cx, { ...WORLD, lists: "none" });

      const answer = await mcp.tool("read", {
        url: mcp.upstream.url("/v1/me"),
      });
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain("no_credential");
      expect(answer.text).toContain('"error":"not_in_session"');
      expect(answer.text).toContain(`"service_id":"${cx.ids.vault}-sec-0"`);
      expect(answer.text).toContain(
        `/v/${cx.ids.vault}?session=${cx.ids.session}`,
      );
      expect(answer.text).not.toContain("?add=");
      expect(answer.text).not.toContain(SECRET);
      expect(mcp.upstream.requests()).toHaveLength(0);

      // Asked first, the answer is the same one.
      const asked = await mcp.tool("request_service", { name: "127.0.0.1" });
      expect(JSON.parse(asked.text)).toMatchObject({
        decision: "no_service",
        code: "not_in_session",
        url: expect.stringContaining(`?session=${cx.ids.session}`),
      });
    },
  );

  scenario(
    "a service the vault never gives to agents is refused, and is not said to have gone out",
    async (cx) => {
      const mcp = await connect(cx, WORLD);
      const secretId = `${cx.ids.vault}-sec-0`;
      await savePermissions(
        cx,
        cx.ids.vault,
        { table: "secret", id: secretId },
        { service: "never", tools: [] },
      );
      await flushVaultCache(mcp.gw.origin, cx.ids.apiKey);

      const answer = await mcp.tool("read", {
        url: mcp.upstream.url("/v1/me"),
      });
      expect(answer.isError).toBe(true);
      expect(answer.text).toContain("no_credential");
      expect(answer.text).toContain('"error":"permission_never"');
      // A proxied call goes out bare and says so. This one was not sent.
      expect(answer.text).toContain("so the call was not sent");
      expect(answer.text).toContain(`/v/${cx.ids.vault}?service=${secretId}`);
      expect(mcp.upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a redirect and a next page name the service's own address, not the gateway's",
    async (cx) => {
      const mcp = await connect(cx, WORLD);
      const next = mcp.upstream.url("/v1/items?page=2");
      mcp.upstream.respond({
        status: 302,
        headers: { location: "/v1/moved", link: `<${next}>; rel="next"` },
      });

      const answer = await mcp.tool("read", {
        url: mcp.upstream.url("/v1/items"),
      });
      expect(answer.text).toContain("HTTP 302");
      expect(answer.text).toContain(
        `location: ${mcp.upstream.url("/v1/moved")}`,
      );
      expect(answer.text).toContain(`link: <${next}>; rel="next"`);
      expect(answer.text).not.toContain(mcp.gw.origin);
      // The redirect is the model's to follow: one call, one request.
      expect(mcp.upstream.requests()).toHaveLength(1);
    },
  );

  scenario("a long answer is cut, and says so", async (cx) => {
    const mcp = await connect(cx, WORLD);
    mcp.upstream.respond({ status: 200, body: "a".repeat(300 * 1024) });

    const answer = await mcp.tool("read", { url: mcp.upstream.url("/big") });
    expect(answer.isError).toBe(false);
    expect(answer.text).toContain("The body was cut");
    expect(answer.text.length).toBeLessThan(260 * 1024);
  });

  scenario(
    "read sends a GET that reads to an app where some GETs act, and not one that acts",
    async (cx) => {
      // The connection was given no service, so the gateway answers what it
      // is sent and nothing leaves this machine.
      const mcp = await connect(cx, {
        ...WORLD,
        lists: "none",
        appConnections: [{ provider: "aws" }],
      });

      const acts = await mcp.tool("read", {
        url: "https://ec2.us-east-1.amazonaws.com/?Action=DescribeInstances",
      });
      expect(acts.isError).toBe(true);
      expect(acts.text).toContain("read does not send it");
      expect(mcp.sentToGateway()).toHaveLength(0);

      // No other tool sends a GET.
      const written = await mcp.tool("write", {
        method: "GET",
        url: "https://ec2.us-east-1.amazonaws.com/?Action=DescribeInstances",
      });
      expect(written.isError).toBe(true);
      expect(mcp.sentToGateway()).toHaveLength(0);

      // A listing on the same app has no other form, so it is sent on.
      const listing = "/2015-03-31/functions";
      const reads = await mcp.tool("read", {
        url: `https://lambda.us-east-1.amazonaws.com${listing}`,
      });
      expect(reads.text).toContain("not_in_session");
      expect(mcp.sentToGateway().map((call) => call.url)).toEqual([
        `${mcp.gw.origin}/r/lambda.us-east-1.amazonaws.com${listing}`,
      ]);
    },
  );

  scenario("an address that is not plain https is not sent", async (cx) => {
    const mcp = await connect(cx, WORLD);
    const { authority } = mcp.upstream;

    for (const url of [
      `http://${authority}/v1/items`,
      `https://user:pass@${authority}/v1/items`,
      "not an address",
    ]) {
      const answer = await mcp.tool("read", { url });
      expect(answer.isError).toBe(true);
    }
    expect(mcp.sentToGateway()).toHaveLength(0);
  });

  scenario(
    "a path cannot climb out to the gateway's own routes",
    async (cx) => {
      const mcp = await connect(cx, WORLD);

      await mcp.tool("read", {
        url: `${mcp.upstream.url("/a")}/../../../internal/check`,
      });
      await mcp.tool("read", {
        url: `${mcp.upstream.url("/a")}/%2e%2e/%2e%2e/%2e%2e/v1/approvals/pending`,
      });

      const prefix = `${mcp.gw.origin}/r/${mcp.upstream.authority}/`;
      const sent = mcp.sentToGateway();
      expect(sent).toHaveLength(2);
      for (const call of sent) expect(call.url.startsWith(prefix)).toBe(true);
    },
  );
});
