import { describe, expect, onTestFinished } from "vitest";

import { flushVaultCache } from "../src/control.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import type { HttpResponse } from "../src/http.js";
import {
  WITH_DOORS,
  approvePage,
  decide,
  outcomeOf,
  send,
  type AgentCall,
  type Route,
} from "../src/kept.js";
import { callOnTunnel, openTunnel } from "../src/mitm.js";
import { scenario, type Cx } from "../src/scenario.js";
import { endSession } from "../src/session.js";

/**
 * The gateway's own answers in the error format of the service called,
 * through the real binary. A client that shows only what its service puts
 * the words in still shows the approve link, and does not send the call
 * again by itself.
 *
 * - The words, and the gateway's whole answer under `onecli`, are in a body
 *   of the service's own format. Slack's and Snowflake's come with a 200 and
 *   Dropbox's with a 400: their clients read the words under no other status.
 *   One that refuses the session is a 401 for all of them.
 * - An MCP client's call gets a JSON-RPC error, whatever its server.
 * - A service that is not listed gets the gateway's JSON as it is.
 * - The service's own answer passes untouched, and the outcome door gives a
 *   refusal as the gateway writes it for everyone.
 *
 * AWS's formats are in `kept-call-answers.test.ts`. Hermetic: every service
 * is the local forward proxy (see `src/forward-proxy.ts`).
 */

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};

interface FormatCase {
  readonly service: string;
  readonly host: string;
  readonly call: AgentCall;
  readonly status: number;
  /** The body around the words. `code` is the gateway's own code. */
  body(code: string, words: string): Record<string, unknown>;
}

const post = (path: string): AgentCall => ({
  method: "POST",
  path,
  headers: { "content-type": "application/json" },
  body: "{}",
});

const CASES: ReadonlyArray<FormatCase> = [
  {
    service: "Google, whose clients read a numeric code",
    host: "people.googleapis.com",
    call: post("/v1/people:createContact"),
    status: 403,
    body: (code, words) => ({
      error: { code: 403, status: code, message: words },
    }),
  },
  {
    service: "Stripe",
    host: "api.stripe.com",
    call: post("/v1/customers"),
    status: 403,
    body: (code, words) => ({
      type: "error",
      error: { type: code, code, message: words },
    }),
  },
  {
    service: "Slack, under a 200",
    host: "slack.com",
    call: post("/api/chat.postMessage"),
    status: 200,
    body: (code, words) => ({
      ok: false,
      error: code,
      response_metadata: { messages: [`[ERROR] ${words}`] },
    }),
  },
  {
    service: "Dropbox, under a 400",
    host: "api.dropboxapi.com",
    call: post("/2/files/create_folder_v2"),
    status: 400,
    body: (code, words) => ({
      error_summary: words,
      error: { ".tag": code },
      user_message: { locale: "en", text: words },
    }),
  },
  {
    service: "Snowflake, whose drivers read a message only in a 200",
    host: "acme.snowflakecomputing.com",
    call: post("/session/v1/login-request"),
    status: 200,
    body: (_code, words) => ({
      success: false,
      code: "403",
      message: words,
      data: {},
    }),
  },
  {
    service: "an MCP server, told by what its client accepts",
    host: "mcp.example.com",
    call: {
      method: "POST",
      path: "/mcp",
      headers: MCP_HEADERS,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    },
    status: 403,
    body: (_code, words) => ({
      jsonrpc: "2.0",
      id: null,
      error: { code: 403, message: words },
    }),
  },
];

const UNLISTED = "api.example.com";

const objectOf = (res: HttpResponse): Record<string, unknown> => {
  const body: unknown = res.json();
  if (typeof body !== "object" || body === null) {
    throw new Error(`not a JSON object: ${res.body}`);
  }
  return { ...body };
};

/** The gateway's own answer in `res`, and what is around it. */
const split = (res: HttpResponse) => {
  const { onecli, ...around } = objectOf(res);
  if (typeof onecli !== "object" || onecli === null) {
    throw new Error(`no onecli in: ${res.body}`);
  }
  const answer: Record<string, unknown> = { ...onecli };
  return { answer, around };
};

const start = async (cx: Cx) => {
  const proxy = await startForwardProxy({
    respond: () => ({
      status: 200,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ made: "by the service" }),
    }),
  });
  onTestFinished(() => proxy.close());
  await cx.seed({
    withApiKey: true,
    rules: [
      {
        name: "asks-first",
        action: "allow",
        requireApproval: true,
        targets: [...CASES.map((one) => one.host), UNLISTED].map(
          (hostPattern) => ({ hostPattern }),
        ),
      },
    ],
  });
  const gw = await cx.startGateway({
    env: {
      ...WITH_DOORS.env,
      HTTP_PROXY: proxy.url,
      HTTPS_PROXY: proxy.url,
      NO_PROXY: "127.0.0.1",
    },
  });
  const to = (authority: string, door: Route["door"] = "proxy"): Route => ({
    gw,
    authority,
    token: cx.ids.sessionToken,
    door,
  });
  const actor = { workspaceId: cx.ids.vault, userId: cx.ids.user };
  const session = { workspaceId: cx.ids.vault, sessionId: cx.ids.session };
  return { proxy, gw, to, actor, session };
};

describe("the gateway's own answers in a service's error format", () => {
  for (const one of CASES) {
    scenario(
      `${one.service}: the words, the link and the whole answer, then the service's own answer untouched`,
      async (cx) => {
        const { proxy, gw, to, actor } = await start(cx);
        const route = to(one.host);

        const res = await send(route, one.call);
        expect(res.status, res.body).toBe(one.status);
        expect(res.header("content-type")).toBe("application/json");
        expect(res.header("x-onecli-decision")).toBe("needs_approval");
        expect(res.header("x-onecli-error")).toBe("approval_pending");
        expect(res.header("x-should-retry")).toBe("false");
        const approvalId = res.header("x-onecli-approval-id") ?? "";
        const { answer, around } = split(res);
        const link = approvePage(cx.ids.vault, cx.ids.session);
        expect(answer).toMatchObject({
          error: "approval_pending",
          approval_id: approvalId,
          url: link,
        });
        const words = String(answer.message);
        expect(words.endsWith(link), words).toBe(true);
        expect(around).toEqual(one.body("approval_pending", words));
        expect(proxy.requests()).toEqual([]);

        const approved = await decide(gw.origin, approvalId, actor, "approve");
        expect(approved.status, approved.text).toBe(200);
        const again = await send(route, one.call);
        expect(again.status, again.body).toBe(200);
        expect(again.json()).toEqual({ made: "by the service" });
        expect(proxy.requests()).toHaveLength(1);
      },
    );
  }

  scenario(
    "by the tunnel: a person's no is in the format too, and the outcome door gives it as the gateway's JSON",
    async (cx) => {
      const { proxy, gw, to, actor, session } = await start(cx);
      const [google] = CASES;
      if (google === undefined) throw new Error("no case");
      const route = to(google.host, "tunnel");

      const pending = await send(route, google.call);
      expect(pending.status, pending.body).toBe(403);
      expect(split(pending).answer.error).toBe("approval_pending");
      const approvalId = pending.header("x-onecli-approval-id") ?? "";
      const denied = await decide(gw.origin, approvalId, actor, "deny");
      expect(denied.status, denied.text).toBe(200);

      const res = await send(route, google.call);
      expect(res.status, res.body).toBe(403);
      expect(res.header("x-onecli-error")).toBe("manual_approval_denied");
      const { answer, around } = split(res);
      expect(answer.error).toBe("manual_approval_denied");
      expect(around).toEqual(
        google.body("manual_approval_denied", String(answer.message)),
      );
      const outcome = await outcomeOf(gw.origin, approvalId, session);
      expect(outcome.state).toBe("denied");
      expect(proxy.requests()).toEqual([]);
    },
  );

  scenario(
    "a session that ends inside an open tunnel is a 401 in Snowflake's format too",
    async (cx) => {
      const { proxy, gw } = await start(cx);
      const host = "acme.snowflakecomputing.com";
      const tunnel = openTunnel(gw, cx.ids.sessionToken);
      onTestFinished(() => tunnel.close());
      expect((await callOnTunnel(tunnel, host)).status).toBe(200);

      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);

      const res = await callOnTunnel(tunnel, host);
      expect(res.status, res.body).toBe(401);
      expect(res.headers["x-onecli-error"]).toBe("session_over");
      expect(JSON.parse(res.body)).toMatchObject({
        success: false,
        code: "401",
        onecli: { error: "session_over" },
      });
      expect(proxy.requests()).toEqual([]);
    },
  );

  scenario(
    "a service that is not listed gets the gateway's JSON as it is",
    async (cx) => {
      const { to } = await start(cx);
      const res = await send(to(UNLISTED), post("/v1/things"));
      expect(res.status, res.body).toBe(403);
      const body = objectOf(res);
      expect(body.error).toBe("approval_pending");
      expect(body.onecli).toBeUndefined();
    },
  );
});
