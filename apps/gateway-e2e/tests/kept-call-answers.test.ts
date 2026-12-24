import { describe, expect } from "vitest";

import { flushVaultCache } from "../src/control.js";
import { addSecret, permitSecret } from "../src/fixtures.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import type { HttpResponse } from "../src/http.js";
import {
  ASKS_FOR_STUB,
  WITH_DOORS,
  approvePage,
  decide,
  expectPending,
  outcomeOf,
  send,
  type AgentCall,
  type Route,
} from "../src/kept.js";
import { throughProxy } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * How the gateway's own answers about a kept call are told apart from a
 * service's, and how an AWS client reads them, through the real binary.
 *
 * - Every answer the gateway writes itself names its code in
 *   `X-OneCLI-Error`. A service's own header of that name never reaches the
 *   agent, on a live answer or on one replayed from a kept call, and nor
 *   does a service's own `X-OneCLI-Approval-Id`.
 * - An AWS client shows only an error in its service's own shape. So a
 *   request to an AWS host gets `approval_pending`, and a refusal replayed
 *   from a kept call, in that shape, with the code, the words and the
 *   approve link in it. The status and the headers stay. The service's own
 *   answer passes untouched.
 *
 * Hermetic: AWS is the local forward proxy. Nothing reaches AWS, but the
 * gateway does look the host's name up first (see `src/forward-proxy.ts`).
 */

/** The text of an XML error's `<Message>`, its markup read back. */
const xmlMessage = (body: string): string => {
  const found = /<Message>([\s\S]*)<\/Message>/.exec(body);
  if (found?.[1] === undefined) {
    throw new Error(`no <Message> in: ${body}`);
  }
  return found[1]
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
};

/** What the forward proxy answers as AWS, for each host a scene calls. */
const AWS_ANSWERS: Readonly<
  Record<string, { contentType: string; body: string }>
> = {
  "sts.amazonaws.com": {
    contentType: "text/xml",
    body: "<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>",
  },
  "dynamodb.us-east-1.amazonaws.com": {
    contentType: "application/x-amz-json-1.0",
    body: JSON.stringify({ TableNames: ["orders"] }),
  },
  "examplebucket.s3.amazonaws.com": {
    contentType: "text/plain",
    body: "the object's own bytes",
  },
};

/** One AWS protocol: a call in it, and how its clients read an error. */
interface AwsCase {
  readonly protocol: string;
  readonly host: keyof typeof AWS_ANSWERS & string;
  readonly call: AgentCall;
  /** The content type an error in this shape carries. */
  readonly errorType: string;
  /** The code and the words of an error in this shape. */
  read(res: HttpResponse): { code: string; message: string };
}

const fromXml =
  (around: (code: string) => string) =>
  (res: HttpResponse): { code: string; message: string } => {
    const code = /<Code>([^<]*)<\/Code>/.exec(res.body)?.[1] ?? "";
    // The whole shape, not only its two fields.
    expect(res.body).toContain(around(code));
    expect(res.body.startsWith("<?xml")).toBe(true);
    return { code, message: xmlMessage(res.body) };
  };

const AWS_CASES: ReadonlyArray<AwsCase> = [
  {
    protocol: "the query protocol (STS)",
    host: "sts.amazonaws.com",
    call: {
      method: "POST",
      path: "/",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "Action=GetCallerIdentity&Version=2011-06-15",
    },
    errorType: "text/xml",
    read: fromXml(
      (code) =>
        `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>`,
    ),
  },
  {
    protocol: "a JSON protocol (DynamoDB)",
    host: "dynamodb.us-east-1.amazonaws.com",
    call: {
      method: "POST",
      path: "/",
      headers: {
        "content-type": "application/x-amz-json-1.0",
        "x-amz-target": "DynamoDB_20120810.ListTables",
      },
      body: "{}",
    },
    errorType: "application/json",
    read: (res) => {
      const body: unknown = res.json();
      if (
        typeof body !== "object" ||
        body === null ||
        !("__type" in body) ||
        typeof body.__type !== "string" ||
        !("message" in body) ||
        typeof body.message !== "string"
      ) {
        throw new Error(`not a JSON-protocol error: ${res.body}`);
      }
      // The gateway's own JSON stays, with the code where AWS clients look.
      expect(body).toMatchObject({ error: body.__type });
      expect(res.header("x-amzn-errortype")).toBe(body.__type);
      return { code: body.__type, message: body.message };
    },
  },
  {
    protocol: "S3",
    host: "examplebucket.s3.amazonaws.com",
    call: { method: "GET", path: "/reports/2026.csv" },
    errorType: "application/xml",
    read: fromXml((code) => `<Error><Code>${code}</Code><Message>`),
  },
];

/** A world that asks a person for every AWS host of the cases, a gateway
 * whose way out is the forward proxy, and the proxy as AWS. */
const startAws = async (cx: Cx) => {
  const proxy = await startForwardProxy({
    respond: (seen) => {
      const answer = AWS_ANSWERS[new URL(seen.url).hostname];
      return answer === undefined
        ? { status: 404 }
        : {
            status: 200,
            headers: { "content-type": answer.contentType },
            body: answer.body,
          };
    },
  });
  await cx.seed({
    withApiKey: true,
    rules: [
      {
        name: "aws-needs-approval",
        action: "allow",
        requireApproval: true,
        targets: Object.keys(AWS_ANSWERS).map((hostPattern) => ({
          hostPattern,
        })),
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
  const to = (host: string): Route => ({
    gw,
    authority: host,
    token: cx.ids.sessionToken,
    door: "proxy",
  });
  const actor = { workspaceId: cx.ids.vault, userId: cx.ids.user };
  const session = { workspaceId: cx.ids.vault, sessionId: cx.ids.session };
  return { proxy, gw, to, actor, session };
};

describe("the gateway's own answers name their code", () => {
  scenario(
    "a service's own X-OneCLI-Error and X-OneCLI-Approval-Id never reach the agent, live or replayed from a kept call",
    async (cx) => {
      const upstream = await cx.upstream();
      upstream.respond({
        status: 200,
        headers: {
          "x-onecli-error": "approval_pending",
          "x-onecli-approval-id": "the-service-made-this-up",
          "x-service-header": "from-the-service",
        },
        body: JSON.stringify({ ok: true }),
      });
      await cx.seed({
        withApiKey: true,
        permitAll: true,
        secrets: [
          { hostPattern: "127.0.0.1", headerName: "x-test-key", value: "k-1" },
        ],
        // Only the send asks a person. A read passes as it is.
        rules: [
          {
            ...ASKS_FOR_STUB,
            targets: [{ hostPattern: "127.0.0.1", pathPattern: "/v1/send" }],
          },
        ],
      });
      const gw = await cx.startGateway(WITH_DOORS);
      const route: Route = {
        gw,
        authority: upstream.authority,
        token: cx.ids.sessionToken,
        door: "proxy",
      };
      const actor = { workspaceId: cx.ids.vault, userId: cx.ids.user };
      const session = { workspaceId: cx.ids.vault, sessionId: cx.ids.session };

      // Live: the service's answer, less the two headers that are the
      // gateway's to write.
      const live = await throughProxy(gw.origin, {
        url: upstream.url("/v1/models"),
        token: cx.ids.sessionToken,
      });
      expect(live.status, live.body).toBe(200);
      expect(live.header("x-service-header")).toBe("from-the-service");
      expect(live.header("x-onecli-error")).toBeUndefined();
      expect(live.header("x-onecli-approval-id")).toBeUndefined();

      // Replayed from a kept call: the same, named as its real approval.
      const call: AgentCall = { method: "POST", path: "/v1/send", body: "{}" };
      const { approvalId } = expectPending(await send(route, call), {
        vault: cx.ids.vault,
        session: cx.ids.session,
      });
      await decide(gw.origin, approvalId, actor, "approve");
      const replayed = await send(route, call);
      expect(replayed.status, replayed.body).toBe(200);
      expect(replayed.header("x-service-header")).toBe("from-the-service");
      expect(replayed.header("x-onecli-error")).toBeUndefined();
      expect(replayed.header("x-onecli-approval-id")).toBe(approvalId);

      // And as the API gives it out.
      const { answer } = await outcomeOf(gw.origin, approvalId, session);
      expect(answer?.headers["x-service-header"]).toBe("from-the-service");
      expect(answer?.headers["x-onecli-error"]).toBeUndefined();
      expect(answer?.headers["x-onecli-approval-id"]).toBeUndefined();
    },
  );
});

describe("a kept call of an AWS client", () => {
  for (const one of AWS_CASES) {
    scenario(
      `${one.protocol}: approval_pending is in the service's error shape, and the approved call returns the service's own answer untouched`,
      async (cx) => {
        const { proxy, gw, to, actor } = await startAws(cx);
        const route = to(one.host);

        const res = await send(route, one.call);
        // The status and the headers are the ones every client gets.
        expect(res.status, res.body).toBe(403);
        expect(res.header("x-onecli-decision")).toBe("needs_approval");
        expect(res.header("x-should-retry")).toBe("false");
        expect(res.header("x-onecli-error")).toBe("approval_pending");
        const approvalId = res.header("x-onecli-approval-id") ?? "";
        expect(approvalId).not.toBe("");
        // The body is the one this service's clients read.
        expect(res.header("content-type")).toBe(one.errorType);
        const told = one.read(res);
        expect(told.code).toBe("approval_pending");
        expect(told.message).toContain(
          approvePage(cx.ids.vault, cx.ids.session),
        );
        expect(told.message).toContain(`onecli approvals wait ${approvalId}`);
        expect(proxy.requests()).toEqual([]);

        const approved = await decide(gw.origin, approvalId, actor, "approve");
        expect(approved.status, approved.text).toBe(200);
        const answer = AWS_ANSWERS[one.host];
        const again = await send(route, one.call);
        expect(again.status, again.body).toBe(200);
        expect(again.body).toBe(answer?.body);
        expect(again.header("content-type")).toBe(answer?.contentType);
        expect(again.header("x-onecli-approval-id")).toBe(approvalId);
        expect(again.header("x-onecli-error")).toBeUndefined();
        expect(proxy.requests().map((seen) => seen.url)).toEqual([
          `http://${one.host}${one.call.path}`,
        ]);
      },
    );
  }

  scenario(
    "by the tunnel an AWS CLI uses, approval_pending and then a person's no are both in the query protocol's XML",
    async (cx) => {
      // No way out is needed: a call that waits and is then denied is never
      // dialed.
      const { proxy, gw, to, actor } = await startAws(cx);
      const [query] = AWS_CASES;
      if (query === undefined) throw new Error("no AWS case");
      const route: Route = { ...to(query.host), door: "tunnel" };

      const pending = await send(route, query.call);
      expect(pending.status, pending.body).toBe(403);
      expect(pending.header("x-onecli-decision")).toBe("needs_approval");
      expect(pending.header("x-onecli-error")).toBe("approval_pending");
      expect(pending.header("content-type")).toBe(query.errorType);
      const approvalId = pending.header("x-onecli-approval-id") ?? "";
      expect(approvalId).not.toBe("");
      const asked = query.read(pending);
      expect(asked.code).toBe("approval_pending");
      expect(asked.message).toContain(
        approvePage(cx.ids.vault, cx.ids.session),
      );

      // The same call again is told the same, in the same shape.
      const again = await send(route, query.call);
      expect(again.header("x-onecli-approval-id")).toBe(approvalId);
      expect(query.read(again).code).toBe("approval_pending");

      const denied = await decide(gw.origin, approvalId, actor, "deny");
      expect(denied.status, denied.text).toBe(200);

      const res = await send(route, query.call);
      expect(res.status, res.body).toBe(403);
      expect(res.header("x-onecli-decision")).toBe("blocked");
      expect(res.header("x-onecli-error")).toBe("manual_approval_denied");
      expect(res.header("content-type")).toBe(query.errorType);
      expect(query.read(res).code).toBe("manual_approval_denied");

      // Told once, the same call asks a person again, in the same
      // shape under a new id.
      const fresh = await send(route, query.call);
      expect(query.read(fresh).code).toBe("approval_pending");
      expect(fresh.header("x-onecli-approval-id")).not.toBe(approvalId);
      expect(proxy.requests()).toEqual([]);
    },
  );

  scenario(
    "a refusal at send time is replayed to an AWS client in its shape, and the outcome door still gives it as the gateway's JSON",
    async (cx) => {
      const { proxy, gw, to, actor, session } = await startAws(cx);
      const [query] = AWS_CASES;
      if (query === undefined) throw new Error("no AWS case");
      const route = to(query.host);

      const pending = await send(route, query.call);
      const approvalId = pending.header("x-onecli-approval-id") ?? "";
      expect(query.read(pending).code).toBe("approval_pending");

      // The call was asked with no service. While it waits the session
      // gets one for its host, so it would no longer go out as approved.
      await addSecret(cx.db.prisma, cx.ids, {
        hostPattern: query.host,
        headerName: "x-test-key",
        value: "k-late",
      });
      await permitSecret(cx.db.prisma, cx.ids);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await decide(gw.origin, approvalId, actor, "approve");

      const res = await send(route, query.call);
      expect(res.status, res.body).toBe(403);
      expect(res.header("x-onecli-decision")).toBe("blocked");
      expect(res.header("x-onecli-approval-id")).toBe(approvalId);
      expect(res.header("x-onecli-error")).toBe("approval_no_longer_valid");
      expect(res.header("content-type")).toBe(query.errorType);
      const told = query.read(res);
      expect(told.code).toBe("approval_no_longer_valid");
      expect(told.message).toContain("Nothing was sent");

      // Answered, and the answer is the refusal as the gateway writes
      // it for everyone.
      const outcome = await outcomeOf(gw.origin, approvalId, session);
      expect(outcome.state).toBe("answered");
      expect(outcome.answer?.status).toBe(403);
      expect(outcome.answer?.bodyEncoding).toBe("utf8");
      expect(JSON.parse(outcome.answer?.body ?? "null")).toMatchObject({
        error: "approval_no_longer_valid",
        approval_id: approvalId,
      });
      expect(proxy.requests()).toEqual([]);
    },
  );
});
