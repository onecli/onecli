import { describe, expect, vi } from "vitest";

import { flushVaultCache, pendingApprovalsNow } from "../src/control.js";
import { startForwardProxy } from "../src/forward-proxy.js";
import type { HttpResponse } from "../src/http.js";
import {
  ASKS_FOR_STUB,
  DOORS,
  KEEP_MS,
  WITH_DOORS,
  approvePage,
  commandsWaiting,
  decide,
  doorCancel,
  doorOutcome,
  doorPending,
  doorSession,
  encodedCommand,
  expectDoorFailure,
  expectNamesItsError,
  expectBeingSent,
  expectNoGatewayHeaders,
  expectPending,
  expectWaits,
  logRow,
  logRows,
  needsTls,
  outcomeOf,
  runId,
  runWords as wordsOfRun,
  send,
  sendAndWait,
  sendToHangUp,
  stoppedForCommand,
  takeAllRoom,
  waitingFor,
  waitingOf,
  type AgentCall,
  type Door,
  type DoorAnswer,
  type Outcome,
  type Route,
  type SessionName,
} from "../src/kept.js";
import { seedWorld, type WorldSpec } from "../src/fixtures.js";
import { newTestIds } from "../src/ids.js";
import {
  postChunked,
  startBinaryUpstream,
  startSilentUpstream,
  startUpstreamOn,
} from "../src/odd-upstreams.js";
import { freePort } from "../src/ports.js";
import { scenario, type Cx } from "../src/scenario.js";
import {
  endSession,
  listOn,
  startSession,
  unlistFrom,
} from "../src/session.js";
import { websocketUpgrade } from "../src/websocket.js";

/**
 * Kept calls, through the real binary on the in-memory stores.
 *
 * A call that needs a person's approval and can be kept is not left waiting
 * on its connection. The gateway stores it, answers `403 approval_pending`
 * at once, and sends it itself, once, when a person approves. The agent
 * collects the answer by sending the very same call again, or the API reads
 * it for the agent through the gateway's outcome door.
 *
 * The times a kept call has (15 minutes to be approved, 15 more for its
 * outcome, 180 seconds on a connection) are not shortened here: the
 * gateway has no setting for them.
 *
 * Hermetic: the upstream is a local stub.
 */

const SECRET = "sk-e2e-kept-call-value";

/** The session's one service, and a rule that asks a person for its host. */
const WORLD = {
  withApiKey: true,
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
  rules: [ASKS_FOR_STUB],
};

/** The call most scenes keep. */
const CALL: AgentCall = {
  method: "POST",
  path: "/v1/send",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text: "Hello, David!" }),
};

/** The answer the stub gives it. */
const SERVICE_ANSWER = {
  status: 201,
  headers: { "x-service-header": "from-the-service" },
  body: JSON.stringify({ delivered: true }),
};

/** A well-formed id no call has. */
const NO_SUCH_ID = "00000000-0000-4000-8000-000000000000";

/** What a scene changes of the usual start. */
interface StartOptions {
  /** The way in. The proxy unless said. */
  readonly door?: Door;
  /** More environment for the gateway. */
  readonly env?: Readonly<Record<string, string>>;
  /** Another world than [`WORLD`]. */
  readonly world?: WorldSpec;
  /** An upstream of the scene's own, instead of the stub's address. */
  readonly authority?: string;
}

/** The scenario's world, its gateway and its session's way in. */
const start = async (cx: Cx, options: StartOptions = {}) => {
  const door = options.door ?? "proxy";
  const upstream = needsTls(door)
    ? await cx.upstreamTls()
    : await cx.upstream();
  upstream.respond(SERVICE_ANSWER);
  await cx.seed(options.world ?? WORLD);
  const gw = await cx.startGateway({
    env: { ...WITH_DOORS.env, ...options.env },
  });
  const route: Route = {
    gw,
    authority: options.authority ?? upstream.authority,
    token: cx.ids.sessionToken,
    door,
  };
  const actor = { workspaceId: cx.ids.vault, userId: cx.ids.user };
  const session: SessionName = {
    workspaceId: cx.ids.vault,
    sessionId: cx.ids.session,
  };
  const of = { vault: cx.ids.vault, session: cx.ids.session };
  return { upstream, gw, route, actor, session, of };
};

/** One more session on the scenario's vault, listing the same service. */
const secondSession = async (cx: Cx, route: Route) => {
  const made = await startSession(cx, "second", {
    lists: [{ secret: `${cx.ids.vault}-sec-0` }],
  });
  return {
    route: { ...route, token: made.token },
    session: { workspaceId: cx.ids.vault, sessionId: made.id },
    of: { vault: cx.ids.vault, session: made.id },
  };
};

/** The audit row of a session's cancel of its own call `approvalId`. */
const cancelBy = (session: SessionName, approvalId: string) => ({
  vault: session.workspaceId,
  // The session acted: no person is named.
  actor: { kind: "system", system: "agent-session", user: null },
  status: "success",
  metadata: {
    sessionId: session.sessionId,
    vaultId: session.workspaceId,
    by: "session",
    cancelledApprovalId: approvalId,
  },
});

/** The cancels the gateway recorded in the audit trail, oldest first. */
const recordedCancels = async (cx: Cx) => {
  const rows = await cx.db.prisma.auditLog.findMany({
    where: { action: "update", resource: "agent-session" },
    orderBy: { createdAt: "asc" },
  });
  return rows.map((row) => ({
    vault: row.workspaceId,
    actor: { kind: row.actorKind, system: row.systemActor, user: row.userId },
    status: row.status,
    metadata: row.metadata,
  }));
};

/** The call's outcome once it has one: no longer waiting or being sent. */
const settled = async (
  origin: string,
  approvalId: string,
  session: SessionName,
): Promise<Outcome> => {
  for (;;) {
    // The door holds each read open until the state changes.
    const now = await outcomeOf(origin, approvalId, session, 30);
    if (now.state !== "waiting" && now.state !== "sending") return now;
  }
};

/** The answer is the stub's own, named as this approval's. */
const expectServiceAnswer = (res: HttpResponse, approvalId: string): void => {
  expect(res.status, res.body).toBe(SERVICE_ANSWER.status);
  expect(res.body).toBe(SERVICE_ANSWER.body);
  expect(res.header("x-service-header")).toBe("from-the-service");
  expect(res.header("x-onecli-approval-id")).toBe(approvalId);
};

describe("a call that needs approval and can be kept", () => {
  scenario(
    "it is answered at once with approval_pending, nothing is sent, and its card waits",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);

      const asked = Date.now();
      const res = await send(route, CALL);
      const answered = Date.now();
      const pending = expectPending(res, of);

      // At once: not after a wait on the connection.
      expect(answered - asked).toBeLessThan(5_000);
      // It can be approved for 15 minutes from when it was made.
      const life = pending.expiresAt.getTime() - asked;
      expect(life).toBeGreaterThan(KEEP_MS - 5_000);
      expect(life).toBeLessThan(KEEP_MS + 10_000);
      expect(upstream.requests()).toHaveLength(0);

      // The person's list and the session's list name it as a kept
      // call that waits.
      const row = {
        id: pending.approvalId,
        kept: true,
        state: "waiting",
        sendFailure: null,
      };
      expect(await waitingFor(gw.origin, actor)).toEqual([row]);
      expect(await waitingOf(gw.origin, session)).toEqual([row]);

      // The card shows the call and never the agent's own credential.
      const [card] = await pendingApprovalsNow(gw, cx.ids.apiKey);
      expect(card?.id).toBe(pending.approvalId);
      expect(card?.url).toContain("/v1/send");
      expect(JSON.stringify(card)).not.toContain(cx.ids.sessionToken);
      expect(JSON.stringify(card)).not.toContain(SECRET);
    },
  );

  scenario(
    "approved, it is sent once with the service's key, and the same call again gets the service's own answer",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);

      const approved = await decide(gw.origin, approvalId, actor, "approve");
      expect(approved.status, approved.text).toBe(200);
      expect(approved.body).toEqual({ success: true });

      // The gateway sends it itself: no connection of the agent is open.
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.method).toBe("POST");
      expect(sent?.url).toBe(CALL.path);
      expect(sent?.body).toBe(CALL.body);
      expect(sent?.header("content-type")).toBe("application/json");
      expect(sent?.header("x-test-key")).toBe(SECRET);
      expect(sent?.header("proxy-authorization")).toBeUndefined();
      expect(JSON.stringify(sent?.headers)).not.toContain(cx.ids.sessionToken);
      expectNoGatewayHeaders(sent ?? { headers: {} });

      expectServiceAnswer(await send(route, CALL), approvalId);
      // Collecting the answer sent nothing more.
      expect(upstream.requests()).toHaveLength(1);

      // A second decision meets an already answered approval.
      const again = await decide(gw.origin, approvalId, actor, "approve");
      expect(again.status).toBe(404);
      expect(again.body).toEqual({ error: "approval_not_found" });
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "the same call sent while a person has not answered is told approval_pending again at once, with the same id and nothing sent",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const first = expectPending(await send(route, CALL), of);

      for (let attempt = 0; attempt < 3; attempt++) {
        const asked = Date.now();
        const again = expectPending(await send(route, CALL), of);
        // No connection waits for a person.
        expect(Date.now() - asked).toBeLessThan(1_000);
        expect(again.approvalId).toBe(first.approvalId);
        // Its end did not move: 15 minutes from when it was made.
        expect(again.expiresAt.getTime()).toBe(first.expiresAt.getTime());
      }
      // Still one card, and nothing sent.
      expect((await waitingFor(gw.origin, actor)).map((row) => row.id)).toEqual(
        [first.approvalId],
      );
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, first.approvalId, actor, "approve");
      expectServiceAnswer(await send(route, CALL), first.approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "the same call sent while the approved call is being sent waits for the service's answer and gets it",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      // Slower than a resend takes to arrive, and inside the 3 seconds a
      // connection waits for a call being sent.
      upstream.respond({ ...SERVICE_ANSWER, delayMs: 1_500 });
      const { approvalId } = expectPending(await send(route, CALL), of);

      await decide(gw.origin, approvalId, actor, "approve");
      await upstream.waitForRequests(1);
      const asked = Date.now();
      const res = await send(route, CALL);
      // It waited for the send, which had most of its delay left.
      expect(Date.now() - asked).toBeGreaterThan(500);
      expectServiceAnswer(res, approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "the same call sent while the send takes longer than 3 seconds is told the call was approved and is being sent, and the call is still sent once",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      upstream.respond({ ...SERVICE_ANSWER, delayMs: 6_000 });
      const first = expectPending(await send(route, CALL), of);

      await decide(gw.origin, first.approvalId, actor, "approve");
      await upstream.waitForRequests(1);
      const asked = Date.now();
      const told = expectBeingSent(await send(route, CALL), of);
      const waited = Date.now() - asked;
      // The connection waited its 3 seconds for an outcome, and no longer.
      expect(waited).toBeGreaterThanOrEqual(2_900);
      expect(waited).toBeLessThan(5_000);
      expect(told.approvalId).toBe(first.approvalId);
      expect(await waitingOf(gw.origin, session)).toEqual([
        {
          id: first.approvalId,
          kept: true,
          state: "sending",
          sendFailure: null,
        },
      ]);

      // Once the service answered, the same call collects that answer.
      // The list tells when: reading the outcome door would collect it.
      await vi.waitFor(
        async () => expect(await waitingOf(gw.origin, session)).toEqual([]),
        { timeout: 15_000, interval: 100 },
      );
      expectServiceAnswer(await send(route, CALL), first.approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "headers that change on every attempt do not make it another call",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const first = {
        ...CALL,
        headers: {
          ...CALL.headers,
          "user-agent": "agent/1.0",
          date: "Tue, 22 Dec 2026 10:00:00 GMT",
          "x-request-id": "attempt-1",
          traceparent:
            "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
          "amz-sdk-invocation-id": "invocation-1",
          "x-amz-date": "20261222T100000Z",
        },
      };
      const { approvalId } = expectPending(await send(route, first), of);

      const second = {
        ...CALL,
        headers: {
          ...CALL.headers,
          "user-agent": "agent/1.1",
          date: "Tue, 22 Dec 2026 10:00:07 GMT",
          "x-request-id": "attempt-2",
          traceparent:
            "00-1bf7651916cd43dd8448eb211c80319c-c7ad6b7169203331-01",
          "amz-sdk-invocation-id": "invocation-2",
          "x-amz-date": "20261222T100007Z",
        },
      };
      expect(expectPending(await send(route, second), of).approvalId).toBe(
        approvalId,
      );
      expect(await waitingFor(gw.origin, actor)).toHaveLength(1);

      await decide(gw.origin, approvalId, actor, "approve");
      expectServiceAnswer(await send(route, second), approvalId);
      // What goes out is the call as it was first sent.
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.header("x-request-id")).toBe("attempt-1");
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a call changed in its method, path, query, body or a header of its own is a new call with a new id",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const changed: ReadonlyArray<readonly [string, AgentCall]> = [
        ["as first sent", CALL],
        ["another body", { ...CALL, body: JSON.stringify({ text: "Hi." }) }],
        ["another query", { ...CALL, path: `${CALL.path}?draft=1` }],
        ["another path", { ...CALL, path: "/v1/send-later" }],
        ["another method", { ...CALL, method: "PUT" }],
        [
          "another header of its own",
          { ...CALL, headers: { ...CALL.headers, "x-idempotency": "b" } },
        ],
      ];
      const ids: string[] = [];
      for (const [what, call] of changed) {
        const res = await send(route, call);
        expect(res.status, what).toBe(403);
        ids.push(expectPending(res, of).approvalId);
      }
      expect(new Set(ids).size).toBe(changed.length);
      const rows = await waitingFor(gw.origin, actor);
      expect(rows.map((row) => row.id).sort()).toEqual([...ids].sort());
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "identical calls sent in parallel are one card, each is told the same id at once, and the call is sent once",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const told = await Promise.all(
        Array.from({ length: 5 }, () => send(route, CALL)),
      );

      const ids = told.map((res) => expectPending(res, of).approvalId);
      const [approvalId] = ids;
      if (approvalId === undefined) throw new Error("no call was answered");
      expect(new Set(ids).size).toBe(1);
      const rows = await waitingFor(gw.origin, actor);
      expect(rows.map((row) => row.id)).toEqual([approvalId]);
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, approvalId, actor, "approve");
      expectServiceAnswer(await send(route, CALL), approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a person denies it, and the same call is told so once with nothing sent, then is a new call",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);

      const denied = await decide(gw.origin, approvalId, actor, "deny");
      expect(denied.status, denied.text).toBe(200);
      expect(await waitingFor(gw.origin, actor)).toEqual([]);

      const res = await send(route, CALL);
      expect(res.status).toBe(403);
      expect(res.json()).toMatchObject({
        error: "manual_approval_denied",
        reason: "declined",
        approval_id: approvalId,
      });
      expect(res.header("x-onecli-decision")).toBe("blocked");
      expect(res.header("x-should-retry")).toBe("false");
      expect(expectNamesItsError(res)).toBe("manual_approval_denied");
      // As today: this answer names its approval in the body only.
      expect(res.header("x-onecli-approval-id")).toBeUndefined();
      // Telling it made no card.
      expect(await waitingFor(gw.origin, actor)).toEqual([]);

      expect((await outcomeOf(gw.origin, approvalId, session)).state).toBe(
        "denied",
      );
      expect(upstream.requests()).toHaveLength(0);

      // Told once, the same call asks a person again.
      const fresh = expectPending(await send(route, CALL), of);
      expect(fresh.approvalId).not.toBe(approvalId);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "once a denial was read through the outcome door, the same call is a new call",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);
      await decide(gw.origin, approvalId, actor, "deny");
      expect((await outcomeOf(gw.origin, approvalId, session)).state).toBe(
        "denied",
      );

      const fresh = expectPending(await send(route, CALL), of);
      expect(fresh.approvalId).not.toBe(approvalId);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "once the answer was collected by the same call, the same call is a new call",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);
      await decide(gw.origin, approvalId, actor, "approve");
      expectServiceAnswer(await send(route, CALL), approvalId);

      const fresh = expectPending(await send(route, CALL), of);
      expect(fresh.approvalId).not.toBe(approvalId);
      // The new call waits for its own approval: it was not sent.
      expect(upstream.requests()).toHaveLength(1);

      await decide(gw.origin, fresh.approvalId, actor, "approve");
      expectServiceAnswer(await send(route, CALL), fresh.approvalId);
      expect(upstream.requests()).toHaveLength(2);
    },
  );

  scenario(
    "once the answer was read through the outcome door, the same call is a new call",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);
      await decide(gw.origin, approvalId, actor, "approve");
      expect((await settled(gw.origin, approvalId, session)).state).toBe(
        "answered",
      );

      const fresh = expectPending(await send(route, CALL), of);
      expect(fresh.approvalId).not.toBe(approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a session with 50 calls waiting gets 429 for the next one, and nothing more is kept",
    async (cx) => {
      const { upstream, gw, route, session, of } = await start(cx);
      const numbered = (n: number): AgentCall => ({
        ...CALL,
        body: JSON.stringify({ n }),
      });
      const ids: string[] = [];
      for (let from = 0; from < 50; from += 10) {
        const batch = await Promise.all(
          Array.from({ length: 10 }, (_, i) => send(route, numbered(from + i))),
        );
        for (const res of batch) ids.push(expectPending(res, of).approvalId);
      }
      expect(new Set(ids).size).toBe(50);

      const res = await send(route, numbered(50));
      expect(res.status, res.body).toBe(429);
      expect(expectNamesItsError(res)).toBe("too_many_pending_approvals");
      expect(res.header("x-onecli-decision")).toBe("needs_approval");
      expect(res.header("x-should-retry")).toBe("false");
      expect(res.header("x-onecli-approval-id")).toBeUndefined();
      const body: unknown = res.json();
      expect(body).toMatchObject({
        error: "too_many_pending_approvals",
        message: expect.any(String),
        url: approvePage(of.vault, of.session),
      });
      expect(Object.keys(body ?? {}).sort()).toEqual([
        "error",
        "message",
        "url",
      ]);
      expect(await waitingOf(gw.origin, session)).toHaveLength(50);

      // The cap is the session's: another session of the vault keeps its own.
      const other = await secondSession(cx, route);
      expectPending(await send(other.route, numbered(50)), other.of);
      expect(await waitingOf(gw.origin, session)).toHaveLength(50);

      // One waiting call fewer, and the next one is kept.
      const cancelled = await doorCancel(gw.origin, ids[0] ?? "", {
        ...session,
      });
      expect(cancelled.status, cancelled.text).toBe(200);
      const kept = expectPending(await send(route, numbered(50)), of);
      expect(ids).not.toContain(kept.approvalId);
      expect(upstream.requests()).toHaveLength(0);
    },
    120_000,
  );
});

describe("the request log of a kept call", () => {
  scenario(
    "each kept call has one row, opened as pending and closed with how it ended: never a second row",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const numbered = (n: number): AgentCall => ({
        ...CALL,
        body: JSON.stringify({ n }),
      });
      const keep = async (n: number) => {
        const { approvalId } = expectPending(
          await send(route, numbered(n)),
          of,
        );
        const opened = await logRow(cx, approvalId, "approval_pending");
        return { approvalId, opened };
      };

      // Approved: the row closes with the service's status and who approved.
      const approved = await keep(1);
      await decide(gw.origin, approved.approvalId, actor, "approve");
      const sent = await logRow(cx, approved.approvalId, "approval_approved");
      expect(sent.id).toBe(approved.opened.id);
      expect(sent.status).toBe(SERVICE_ANSWER.status);
      expect(sent.extra.approved_by).toBe(cx.ids.user);
      // Collecting the answer, by the same call and by the door, adds none.
      expectServiceAnswer(await send(route, numbered(1)), approved.approvalId);
      await outcomeOf(gw.origin, approved.approvalId, session);

      // Denied.
      const denied = await keep(2);
      await decide(gw.origin, denied.approvalId, actor, "deny");
      const refused = await logRow(cx, denied.approvalId, "approval_denied");
      expect(refused.id).toBe(denied.opened.id);
      // The log's own word for a person's no, as for a held call.
      expect(refused.extra.approval_reason).toBe("denied");
      expect(refused.extra.approved_by).toBe(cx.ids.user);

      // Cancelled by its agent: nobody decided.
      const cancelled = await keep(3);
      await doorCancel(gw.origin, cancelled.approvalId, { ...session });
      const dropped = await logRow(
        cx,
        cancelled.approvalId,
        "approval_cancelled",
      );
      expect(dropped.id).toBe(cancelled.opened.id);

      // The same call sent again is a new call with a row of its own.
      const again = await keep(1);
      expect(again.approvalId).not.toBe(approved.approvalId);
      expect(again.opened.id).not.toBe(approved.opened.id);

      // Four calls, four rows, and none grew a second one meanwhile.
      for (const one of [approved, denied, cancelled, again]) {
        expect(await logRows(cx, one.approvalId)).toHaveLength(1);
      }
      expect(
        await cx.db.prisma.requestLog.count({
          where: { agentSessionId: cx.ids.session },
        }),
      ).toBe(4);
      // Neither credential is in a row.
      const all = JSON.stringify(
        await cx.db.prisma.requestLog.findMany({
          where: { agentSessionId: cx.ids.session },
        }),
      );
      expect(all).not.toContain(SECRET);
      expect(all).not.toContain(cx.ids.sessionToken);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a kept call a rule blocks by the time a person approves is not sent, and its refusal closes its own row: the send adds none",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);
      const opened = await logRow(cx, approvalId, "approval_pending");

      // The rule that asked now blocks.
      await cx.db.prisma.policyRuleV2.update({
        where: { id: `${cx.ids.vault}-rule-0` },
        data: { action: "block", requireApproval: false },
      });
      await flushVaultCache(gw.origin, cx.ids.apiKey);

      await decide(gw.origin, approvalId, actor, "approve");
      const ended = await settled(gw.origin, approvalId, session);
      // Answered by the gateway's own refusal: the call did not run.
      expect(ended.state).toBe("answered");
      expect(ended.answer?.status).toBe(403);
      expect(ended.answer?.headers["x-onecli-error"]).toBe("blocked_by_policy");
      expect(upstream.requests()).toHaveLength(0);

      const closed = await logRow(cx, approvalId, "approval_denied");
      expect(closed.id).toBe(opened.id);
      expect(closed.status).toBe(403);
      expect(closed.extra.approval_reason).toBe("no_longer_allowed");
      expect(closed.extra.approved_by).toBe(cx.ids.user);
      // One call, one row: the refused send wrote none of its own.
      expect(
        await cx.db.prisma.requestLog.count({
          where: { agentSessionId: cx.ids.session },
        }),
      ).toBe(1);
    },
  );

  scenario(
    "a kept call refused on its way out by something that is not a rule leaves one row too: its own",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);
      const opened = await logRow(cx, approvalId, "approval_pending");

      // The key may no longer go over plain http, which is how the stub is
      // reached. No rule changed. This refusal records itself for any
      // other call, before the forward pipeline is entered.
      await cx.db.prisma.secret.update({
        where: { id: `${cx.ids.vault}-sec-0` },
        data: { allowPlainHttp: false },
      });
      await flushVaultCache(gw.origin, cx.ids.apiKey);

      await decide(gw.origin, approvalId, actor, "approve");
      const ended = await settled(gw.origin, approvalId, session);
      expect(ended.state).toBe("answered");
      expect(ended.answer?.status).toBe(403);
      expect(ended.answer?.headers["x-onecli-error"]).toBe("cleartext_refused");
      expect(upstream.requests()).toHaveLength(0);

      const closed = await logRow(cx, approvalId, "approval_denied");
      expect(closed.id).toBe(opened.id);
      expect(closed.status).toBe(403);
      expect(closed.extra.approval_reason).toBe("no_longer_allowed");
      expect(
        await cx.db.prisma.requestLog.count({
          where: { agentSessionId: cx.ids.session },
        }),
      ).toBe(1);
    },
  );
});

/**
 * A person can stop a rule asking while a call it asked for is kept. The
 * same call sent again is still that kept call: it is answered by where the
 * kept call stands and never forwarded beside it, so the service sees the
 * call once.
 */
describe("a kept call whose rule stops asking", () => {
  /** Turn the scenario's asking rule into one that lets the call pass. */
  const stopAsking = async (cx: Cx, origin: string): Promise<void> => {
    await cx.db.prisma.policyRuleV2.update({
      where: { id: `${cx.ids.vault}-rule-0` },
      data: { requireApproval: false },
    });
    await flushVaultCache(origin, cx.ids.apiKey);
  };

  /** Another call of the session, which shows the rule no longer asks. */
  const OTHER: AgentCall = { ...CALL, body: JSON.stringify({ text: "Hi." }) };

  scenario(
    "the rule stops asking while the card waits, a person approves, and the same call gets the kept answer: the service sees the call once",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);

      await stopAsking(cx, gw.origin);
      expect((await send(route, OTHER)).status).toBe(SERVICE_ANSWER.status);
      await decide(gw.origin, approvalId, actor, "approve");

      expectServiceAnswer(await send(route, CALL), approvalId);
      expect(upstream.requests().map((seen) => seen.body)).toEqual([
        OTHER.body,
        CALL.body,
      ]);
    },
  );

  scenario(
    "a person approves, then the rule stops asking: the same call gets the kept answer once, and only the send after that goes out as a new call",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);
      await decide(gw.origin, approvalId, actor, "approve");
      await upstream.waitForRequests(1);

      await stopAsking(cx, gw.origin);
      expectServiceAnswer(await send(route, CALL), approvalId);
      expect(upstream.requests()).toHaveLength(1);

      // Collected, the same call is a new call, and no rule asks now.
      const live = await send(route, CALL);
      expect(live.status, live.body).toBe(SERVICE_ANSWER.status);
      expect(live.header("x-onecli-approval-id")).toBeUndefined();
      expect(upstream.requests()).toHaveLength(2);
    },
  );

  scenario(
    "the rule stops asking while the card waits, and the same call sent before a person answers is still told approval_pending under the same id",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const first = expectPending(await send(route, CALL), of);

      await stopAsking(cx, gw.origin);
      expect((await send(route, OTHER)).status).toBe(SERVICE_ANSWER.status);

      const again = expectPending(await send(route, CALL), of);
      expect(again.approvalId).toBe(first.approvalId);
      expect((await waitingFor(gw.origin, actor)).map((row) => row.id)).toEqual(
        [first.approvalId],
      );
      expect(upstream.requests().map((seen) => seen.body)).toEqual([
        OTHER.body,
      ]);

      // A kept call is answered only by a person: the card is still the
      // way out, once.
      await decide(gw.origin, first.approvalId, actor, "approve");
      expectServiceAnswer(await send(route, CALL), first.approvalId);
      expect(upstream.requests().map((seen) => seen.body)).toEqual([
        OTHER.body,
        CALL.body,
      ]);
    },
  );

  scenario(
    "the same call sent with X-OneCLI-Keep: false while it is kept is answered as the kept call, and only a new call waits on its connection",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const unkept: AgentCall = {
        ...CALL,
        headers: { ...CALL.headers, "x-onecli-keep": "false" },
      };
      const { approvalId } = expectPending(await send(route, CALL), of);
      const oneCard = async () =>
        expect(
          (await waitingFor(gw.origin, actor)).map((row) => row.id),
        ).toEqual([approvalId]);

      // The header decides how a new call waits. This one is not new.
      expect(expectPending(await send(route, unkept), of).approvalId).toBe(
        approvalId,
      );
      await oneCard();

      await stopAsking(cx, gw.origin);
      expect((await send(route, OTHER)).status).toBe(SERVICE_ANSWER.status);
      expect(expectPending(await send(route, unkept), of).approvalId).toBe(
        approvalId,
      );
      await oneCard();
      expect(upstream.requests().map((seen) => seen.body)).toEqual([
        OTHER.body,
      ]);

      await decide(gw.origin, approvalId, actor, "approve");
      expectServiceAnswer(await send(route, unkept), approvalId);
      expect(upstream.requests().map((seen) => seen.body)).toEqual([
        OTHER.body,
        CALL.body,
      ]);

      // Collected, it is a new call, which no rule asks about now.
      const live = await send(route, unkept);
      expect(live.status, live.body).toBe(SERVICE_ANSWER.status);
      expect(live.header("x-onecli-approval-id")).toBeUndefined();
      const sent = upstream.requests();
      expect(sent).toHaveLength(3);
      for (const seen of sent) expectNoGatewayHeaders(seen);
    },
  );
});

/**
 * A rule can also change to refuse the call: to block it, or to let only so
 * many calls through. What the agent says of a call OneCLI keeps for it is
 * heard before any rule judges the call it says it with: the same call again
 * is answered by where the kept call stands, and a call that replaces one
 * withdraws it. The rule is met by the kept call, when it is sent.
 */
describe("a kept call whose rule changed to refuse it", () => {
  const ruleNow = async (
    cx: Cx,
    origin: string,
    data: { action?: "block"; rateLimit?: number; rateLimitWindow?: "minute" },
  ): Promise<void> => {
    await cx.db.prisma.policyRuleV2.update({
      where: { id: `${cx.ids.vault}-rule-0` },
      data: { requireApproval: false, ...data },
    });
    await flushVaultCache(origin, cx.ids.apiKey);
  };
  const OTHER: AgentCall = { ...CALL, body: JSON.stringify({ text: "Hi." }) };

  scenario(
    "sent before the rule allowed one call a minute, the same call again reads its answer: not 429 for the allowance its own send used",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);

      await ruleNow(cx, gw.origin, { rateLimit: 1, rateLimitWindow: "minute" });
      await decide(gw.origin, approvalId, actor, "approve");
      await upstream.waitForRequests(1);
      // The send was the one call of this minute: another call is refused.
      const other = await send(route, OTHER);
      expect(other.status, other.body).toBe(429);
      expect(other.header("x-onecli-error")).toBe("rate_limited");

      // The kept call ran, and its agent reads so.
      expectServiceAnswer(await send(route, CALL), approvalId);
      // Collected, the same call is a new call, and the limit is its to
      // meet.
      const again = await send(route, CALL);
      expect(again.status, again.body).toBe(429);
      expect(again.header("x-onecli-approval-id")).toBeUndefined();
      expect(upstream.requests().map((seen) => seen.body)).toEqual([CALL.body]);
    },
  );

  scenario(
    "the rule now blocks: the same call again is still the kept call, and a person's approval ends it with the refusal, told once",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);

      await ruleNow(cx, gw.origin, { action: "block" });
      // A new call is refused by the rule. The kept one still waits.
      const other = await send(route, OTHER);
      expect(other.status, other.body).toBe(403);
      expect(other.header("x-onecli-error")).toBe("blocked_by_policy");
      expect(expectPending(await send(route, CALL), of).approvalId).toBe(
        approvalId,
      );

      // Approved, it meets the rule as it is sent.
      await decide(gw.origin, approvalId, actor, "approve");
      const refused = await send(route, CALL);
      expect(refused.status, refused.body).toBe(403);
      expect(refused.header("x-onecli-error")).toBe("blocked_by_policy");
      expect(refused.header("x-onecli-approval-id")).toBe(approvalId);
      // Told once: after that it is a new call, which the rule blocks.
      const again = await send(route, CALL);
      expect(again.header("x-onecli-error")).toBe("blocked_by_policy");
      expect(again.header("x-onecli-approval-id")).toBeUndefined();
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "sent before the rule blocked, the same call again reads its answer: a call that ran is never told as blocked",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);
      await decide(gw.origin, approvalId, actor, "approve");
      await upstream.waitForRequests(1);

      await ruleNow(cx, gw.origin, { action: "block" });
      expectServiceAnswer(await send(route, CALL), approvalId);
      const again = await send(route, CALL);
      expect(again.header("x-onecli-error")).toBe("blocked_by_policy");
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a call the rule blocks still withdraws the waiting call it replaces",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const old = expectPending(await send(route, CALL), of);

      await ruleNow(cx, gw.origin, { action: "block" });
      const revised = await send(route, {
        ...OTHER,
        headers: { ...OTHER.headers, "x-onecli-replaces": old.approvalId },
      });
      expect(revised.status, revised.body).toBe(403);
      expect(revised.header("x-onecli-error")).toBe("blocked_by_policy");

      // Its agent no longer wants the old call: nobody approves it now.
      expect((await outcomeOf(gw.origin, old.approvalId, session)).state).toBe(
        "cancelled",
      );
      expect(await recordedCancels(cx)).toEqual([
        cancelBy(session, old.approvalId),
      ]);
      expect(await waitingFor(gw.origin, actor)).toEqual([]);
      expect(upstream.requests()).toHaveLength(0);
    },
  );
});

describe("a kept call whose path was not written in its settled form", () => {
  scenario(
    "it is kept and sent once to the settled path, and both spellings sent again are that same call",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const spelled: AgentCall = { ...CALL, path: "/v1/x/../send" };
      const { approvalId } = expectPending(await send(route, spelled), of);

      // The spelling again, and the path it settles to, are the same call.
      for (const again of [spelled, CALL]) {
        expect(expectPending(await send(route, again), of).approvalId).toBe(
          approvalId,
        );
      }
      expect((await waitingFor(gw.origin, actor)).map((row) => row.id)).toEqual(
        [approvalId],
      );
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, approvalId, actor, "approve");
      expectServiceAnswer(await send(route, spelled), approvalId);
      // The service gets the path that was judged, once.
      expect(upstream.requests().map((seen) => seen.url)).toEqual([CALL.path]);
    },
  );
});

describe("another call of a session with a card waiting", () => {
  scenario(
    "a call no rule asks about goes out whole and at once while another call of its session waits for a person",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx, {
        world: {
          ...WORLD,
          rules: [
            {
              ...ASKS_FOR_STUB,
              targets: [{ hostPattern: "127.0.0.1", pathPattern: CALL.path }],
            },
          ],
        },
      });
      const { approvalId } = expectPending(await send(route, CALL), of);

      // The same body to another path, and another body to a path of its
      // own: neither is the kept call.
      const others: ReadonlyArray<AgentCall> = [
        { ...CALL, path: "/v1/drafts" },
        { ...CALL, path: "/v1/notes", body: JSON.stringify({ note: 1 }) },
      ];
      for (const other of others) {
        const res = await send(route, other);
        expect(res.status, res.body).toBe(SERVICE_ANSWER.status);
        expect(res.body).toBe(SERVICE_ANSWER.body);
        expect(res.header("x-onecli-approval-id")).toBeUndefined();
      }
      const sent = upstream.requests();
      expect(sent.map((seen) => [seen.method, seen.url, seen.body])).toEqual(
        others.map((other) => ["POST", other.path, other.body]),
      );
      for (const seen of sent) {
        expect(seen.header("x-test-key")).toBe(SECRET);
        expectNoGatewayHeaders(seen);
      }

      // The card did not move.
      expect(await waitingFor(gw.origin, actor)).toEqual([
        { id: approvalId, kept: true, state: "waiting", sendFailure: null },
      ]);
    },
  );
});

describe("an organization's room for kept calls", () => {
  scenario(
    "with no room left a new call is held and an answer is kept by its status alone, while another organization keeps as before",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const other = newTestIds();
      await seedWorld(cx.db.prisma, other, WORLD);

      // Kept while there is room.
      const early: AgentCall = { ...CALL, body: JSON.stringify({ n: 1 }) };
      const before = expectPending(await send(route, early), of);

      // 128 MiB, in calls that take about 1.8 MiB each once sealed.
      const filled = await takeAllRoom(route, actor, session);
      expect(filled).toBeGreaterThan(60);
      expect(filled).toBeLessThan(140);
      expect(upstream.requests()).toHaveLength(0);

      // A new call is not refused: it waits on its connection, as a call
      // that cannot be kept does.
      const late: AgentCall = { ...CALL, body: JSON.stringify({ n: 2 }) };
      const waiting = await sendAndWait(route, late);
      const rows = await waitingFor(gw.origin, actor);
      expect(rows.filter((row) => row.kept).map((row) => row.id)).toEqual([
        before.approvalId,
      ]);
      const [held] = rows.filter((row) => !row.kept);
      if (held === undefined) throw new Error("the new call has no card");
      expect(rows).toHaveLength(2);
      await decide(gw.origin, held.id, actor, "approve");
      const answered = await waiting.answer;
      expect(answered.status, answered.body).toBe(SERVICE_ANSWER.status);
      expect(answered.body).toBe(SERVICE_ANSWER.body);
      expect(answered.header("x-service-header")).toBe("from-the-service");
      expect(answered.header("x-onecli-approval-id")).toBeUndefined();
      expect(upstream.requests().map((seen) => seen.body)).toEqual([late.body]);

      // The call kept before is still sent on approval. Its answer, small
      // enough to keep whole, finds no room: its status alone is kept.
      upstream.respond({
        status: 202,
        headers: { "content-type": "text/plain", "x-service-header": "big" },
        body: "a".repeat(512 * 1024),
      });
      await decide(gw.origin, before.approvalId, actor, "approve");
      const res = await send(route, early);
      expect(res.status, res.body.slice(0, 300)).toBe(403);
      expect(expectNamesItsError(res)).toBe("approval_answer_too_large");
      expect(res.json()).toMatchObject({
        error: "approval_answer_too_large",
        approval_id: before.approvalId,
        status: 202,
        message: expect.stringContaining(
          "your organization's kept calls already held as much as they may",
        ),
      });
      expect(res.header("x-onecli-approval-id")).toBe(before.approvalId);
      const outcome = await outcomeOf(gw.origin, before.approvalId, session);
      expect(outcome.state).toBe("answered");
      expect(outcome.answer).toMatchObject({
        status: 202,
        body: "",
        bodyKept: false,
      });
      expect(outcome.answer?.headers).toEqual({});
      expect(upstream.requests().map((seen) => seen.body)).toEqual([
        late.body,
        early.body,
      ]);

      // Room is each organization's own: another one, through the same
      // gateway, keeps a call of the largest size and collects its answer.
      upstream.respond(SERVICE_ANSWER);
      const theirs: Route = { ...route, token: other.sessionToken };
      const large: AgentCall = {
        method: "POST",
        path: "/v1/upload",
        headers: { "content-type": "text/plain" },
        body: "o".repeat(MIB),
      };
      const kept = expectPending(await send(theirs, large), {
        vault: other.vault,
        session: other.session,
      });
      await decide(
        gw.origin,
        kept.approvalId,
        { workspaceId: other.vault, userId: other.user },
        "approve",
      );
      expectServiceAnswer(await send(theirs, large), kept.approvalId);
      expect(upstream.requests()).toHaveLength(3);
    },
  );
});

describe("replacing and cancelling a kept call", () => {
  scenario(
    "a call that names a waiting call in X-OneCLI-Replaces cancels it and is kept itself, and the header is never sent",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const old = expectPending(await send(route, CALL), of);

      const revised: AgentCall = {
        ...CALL,
        body: JSON.stringify({ text: "Hi David." }),
      };
      const fresh = expectPending(
        await send(route, {
          ...revised,
          headers: { ...revised.headers, "x-onecli-replaces": old.approvalId },
        }),
        of,
      );
      expect(fresh.approvalId).not.toBe(old.approvalId);

      // The old one is cancelled, and only the new one is listed.
      expect((await outcomeOf(gw.origin, old.approvalId, session)).state).toBe(
        "cancelled",
      );
      // The cancel is recorded, by ids alone.
      expect(await recordedCancels(cx)).toEqual([
        cancelBy(session, old.approvalId),
      ]);
      const rows = await waitingFor(gw.origin, actor);
      expect(rows.map((row) => row.id)).toEqual([fresh.approvalId]);
      const gone = await decide(gw.origin, old.approvalId, actor, "approve");
      expect(gone.status).toBe(404);
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, fresh.approvalId, actor, "approve");
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.body).toBe(revised.body);
      expectNoGatewayHeaders(sent ?? { headers: {} });
      expect(upstream.requests()).toHaveLength(1);

      // The replaced call sent again is a new call at once.
      const again = expectPending(await send(route, CALL), of);
      expect([old.approvalId, fresh.approvalId]).not.toContain(
        again.approvalId,
      );
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "an id that is not a waiting call of this session is ignored",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const other = await secondSession(cx, route);
      const theirs = expectPending(await send(other.route, CALL), other.of);

      const naming = (id: string, n: number): AgentCall => ({
        ...CALL,
        headers: { ...CALL.headers, "x-onecli-replaces": id },
        body: JSON.stringify({ n }),
      });
      // Another session's waiting call, an id nobody has, and no id at all.
      const kept = [
        expectPending(await send(route, naming(theirs.approvalId, 1)), of),
        expectPending(await send(route, naming(NO_SUCH_ID, 2)), of),
        expectPending(await send(route, naming("not an id", 3)), of),
      ];

      // The other session's call still waits, untouched.
      expect(await waitingOf(gw.origin, other.session)).toEqual([
        {
          id: theirs.approvalId,
          kept: true,
          state: "waiting",
          sendFailure: null,
        },
      ]);
      const mine = await waitingOf(gw.origin, session);
      expect(mine.map((row) => row.id).sort()).toEqual(
        kept.map((one) => one.approvalId).sort(),
      );
      expect(await waitingFor(gw.origin, actor)).toHaveLength(4);
      expect(upstream.requests()).toHaveLength(0);
      // Nothing was cancelled, so nothing is recorded as cancelled.
      expect(await recordedCancels(cx)).toEqual([]);
    },
  );

  scenario(
    "the cancel door cancels a waiting call once, nothing is sent, and the same call is then a new call at once",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);

      const now = await doorCancel(gw.origin, approvalId, { ...session });
      expect(now.status, now.text).toBe(200);
      expect(now.body).toEqual({ cancelled: "now" });

      const already = await doorCancel(gw.origin, approvalId, { ...session });
      expect(already.status, already.text).toBe(200);
      expect(already.body).toEqual({ cancelled: "already" });

      expect((await outcomeOf(gw.origin, approvalId, session)).state).toBe(
        "cancelled",
      );
      // Recorded once: the second cancel changed nothing.
      expect(await recordedCancels(cx)).toEqual([
        cancelBy(session, approvalId),
      ]);
      expect(await waitingFor(gw.origin, actor)).toEqual([]);
      const late = await decide(gw.origin, approvalId, actor, "approve");
      expect(late.status).toBe(404);
      expect(upstream.requests()).toHaveLength(0);

      // A cancelled call sent again is a new call at once. Its agent
      // cancelled it and is told nothing about it.
      const fresh = expectPending(await send(route, CALL), of);
      expect(fresh.approvalId).not.toBe(approvalId);
    },
  );

  scenario(
    "the cancel door answers 409 for a call that settled another way, and 404 for one the session does not have",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);

      const answered = expectPending(await send(route, CALL), of);
      await decide(gw.origin, answered.approvalId, actor, "approve");
      await settled(gw.origin, answered.approvalId, session);

      const other: AgentCall = { ...CALL, body: JSON.stringify({ n: 2 }) };
      const denied = expectPending(await send(route, other), of);
      await decide(gw.origin, denied.approvalId, actor, "deny");

      for (const [what, id] of [
        ["answered", answered.approvalId],
        ["denied", denied.approvalId],
      ] as const) {
        const res = await doorCancel(gw.origin, id, { ...session });
        expect(res.status, what).toBe(409);
        // It stays what it was.
        expect((await outcomeOf(gw.origin, id, session)).state, what).toBe(
          what,
        );
      }

      const mine: AgentCall = { ...CALL, body: JSON.stringify({ n: 3 }) };
      const waiting = expectPending(await send(route, mine), of);
      const second = await secondSession(cx, route);
      for (const [what, res] of [
        ["an id nobody has", doorCancel(gw.origin, NO_SUCH_ID, { ...session })],
        [
          "another session's call",
          doorCancel(gw.origin, waiting.approvalId, { ...second.session }),
        ],
      ] as const) {
        expect((await res).status, what).toBe(404);
      }
      // Another session's cancel left the call waiting.
      expect(
        (await waitingOf(gw.origin, session)).map((row) => row.id),
      ).toEqual([waiting.approvalId]);
      expect(upstream.requests()).toHaveLength(1);
    },
  );
});

/** The `host` of the one waiting call a person's list names. */
const hostOnCard = (list: DoorAnswer): string => {
  expect(list.status, list.text).toBe(200);
  expect(list.body).toMatchObject({ requests: [{ host: expect.any(String) }] });
  const { body } = list;
  if (
    typeof body !== "object" ||
    body === null ||
    !("requests" in body) ||
    !Array.isArray(body.requests) ||
    body.requests.length !== 1
  ) {
    throw new Error(`not one waiting call: ${list.text}`);
  }
  const [row]: unknown[] = body.requests;
  if (
    typeof row !== "object" ||
    row === null ||
    !("host" in row) ||
    typeof row.host !== "string"
  ) {
    throw new Error(`a row without a host: ${list.text}`);
  }
  return row.host;
};

describe("the gateway's doors for a session's kept calls", () => {
  scenario(
    "the outcome door holds a read open while the call waits, and gives the service's answer whole once it is sent",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const pending = expectPending(await send(route, CALL), of);
      const { approvalId } = pending;

      const before = await outcomeOf(gw.origin, approvalId, session);
      expect(before).toMatchObject({
        state: "waiting",
        method: "POST",
        path: CALL.path,
        answer: null,
      });
      // The host is the card's own: the string the person's row carries.
      const cardHost = hostOnCard(await doorPending(gw.origin, actor));
      expect(before.host).toBe(cardHost);
      // While it waits: when it can no longer be approved.
      expect(new Date(before.expiresAt).getTime()).toBe(
        pending.expiresAt.getTime(),
      );
      expect(Date.parse(before.createdAt)).toBeLessThanOrEqual(Date.now());

      // A read that waits answers as soon as the state changes, not at the
      // end of its 30 seconds.
      const asked = Date.now();
      const read = outcomeOf(gw.origin, approvalId, session, 30);
      await decide(gw.origin, approvalId, actor, "approve");
      const moved = await read;
      expect(Date.now() - asked).toBeLessThan(10_000);
      expect(["sending", "answered"]).toContain(moved.state);

      const settledAt = Date.now();
      const after = await settled(gw.origin, approvalId, session);
      expect(after.state).toBe("answered");
      expect(after.host).toBe(cardHost);
      expect(after.answer).toMatchObject({
        status: SERVICE_ANSWER.status,
        body: SERVICE_ANSWER.body,
        bodyEncoding: "utf8",
        bodyKept: true,
      });
      const headers = after.answer?.headers ?? {};
      expect(headers["content-type"]).toBe("application/json");
      expect(headers["x-service-header"]).toBe("from-the-service");
      for (const name of Object.keys(headers)) {
        expect(name).toBe(name.toLowerCase());
      }
      // Once settled: when this record is dropped, 15 minutes on.
      const left = Date.parse(after.expiresAt) - settledAt;
      expect(left).toBeGreaterThan(KEEP_MS - 15_000);
      expect(left).toBeLessThan(KEEP_MS + 15_000);
      // Neither the service's key nor the agent's token is in what is kept.
      expect(JSON.stringify(after)).not.toContain(SECRET);
      expect(JSON.stringify(after)).not.toContain(cx.ids.sessionToken);

      // Read again within its 15 minutes, it answers the same thing.
      expect(await outcomeOf(gw.origin, approvalId, session)).toEqual(after);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "the session door lists only that session's waiting calls",
    async (cx) => {
      const { gw, route, actor, session, of } = await start(cx);
      const other = await secondSession(cx, route);

      const mine = expectPending(await send(route, CALL), of);
      // The very same call of another session is another call.
      const theirs = expectPending(await send(other.route, CALL), other.of);
      expect(theirs.approvalId).not.toBe(mine.approvalId);

      const ids = async (name: SessionName) =>
        (await waitingOf(gw.origin, name)).map((row) => row.id);
      expect(await ids(session)).toEqual([mine.approvalId]);
      expect(await ids(other.session)).toEqual([theirs.approvalId]);
      expect(await waitingFor(gw.origin, actor)).toHaveLength(2);

      // And one session reads no outcome of the other's call.
      const crossed = await doorOutcome(gw.origin, mine.approvalId, {
        ...other.session,
      });
      expect(crossed.status).toBe(404);
      expect(crossed.text).not.toContain(CALL.path);
    },
  );

  scenario(
    "the session, outcome and cancel doors open only to the shared secret, for a session that is live in the vault it names",
    async (cx) => {
      const { upstream, gw, route, session, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);

      const doors = (
        names: Record<string, string>,
        headers?: Record<string, string>,
      ) => ({
        session: doorSession(gw.origin, names, headers),
        outcome: doorOutcome(gw.origin, approvalId, names, headers),
        cancel: doorCancel(gw.origin, approvalId, names, headers),
      });
      const each = async (
        what: string,
        calls: ReturnType<typeof doors>,
        check: (answer: DoorAnswer, label: string) => void,
      ) => {
        for (const [door, answer] of Object.entries(calls)) {
          const got = await answer;
          const label = `${door} door, ${what}`;
          check(got, label);
          expect(got.text, label).not.toContain(approvalId);
        }
      };

      const refusedHeaders: Record<string, Record<string, string>> = {
        "no credential": {},
        "a wrong secret": { "x-gateway-secret": "not-the-secret".repeat(3) },
        "the session's own token": {
          authorization: `Bearer ${cx.ids.sessionToken}`,
        },
        "a person's key": { authorization: `Bearer ${cx.ids.apiKey}` },
      };
      for (const [who, headers] of Object.entries(refusedHeaders)) {
        await each(who, doors({ ...session }, headers), (got, label) =>
          expect(got.status, label).toBe(401),
        );
      }

      const notLive: Record<string, Record<string, string>> = {
        "a session of another vault": {
          workspaceId: cx.ids.vault,
          sessionId: cx.ids.otherSession,
        },
        "this session under another vault": {
          workspaceId: cx.ids.otherVault,
          sessionId: cx.ids.session,
        },
        "a session that does not exist": {
          workspaceId: cx.ids.vault,
          sessionId: `${cx.ids.session}-nobody`,
        },
        "a vault that does not exist": {
          workspaceId: `${cx.ids.vault}-none`,
          sessionId: cx.ids.session,
        },
      };
      for (const [who, names] of Object.entries(notLive)) {
        await each(who, doors(names), (got, label) =>
          expectDoorFailure(got, 403, "FORBIDDEN", label),
        );
      }

      const unreadable: Record<string, Record<string, string>> = {
        "nothing named": {},
        "no session": { workspaceId: cx.ids.vault },
        "no vault": { sessionId: cx.ids.session },
        "a blank session": { ...session, sessionId: " " },
        "a vault too long": { ...session, workspaceId: "w".repeat(201) },
        "a person instead of a session": {
          workspaceId: cx.ids.vault,
          userId: cx.ids.user,
        },
      };
      for (const [what, names] of Object.entries(unreadable)) {
        await each(what, doors(names), (got, label) =>
          expectDoorFailure(got, 400, "INVALID_QUERY", label),
        );
      }
      for (const wait of ["31", "-1", "soon", "1.5"]) {
        expectDoorFailure(
          await doorOutcome(gw.origin, approvalId, { ...session, wait }),
          400,
          "INVALID_QUERY",
          `wait=${wait}`,
        );
      }
      const unknown = await doorOutcome(gw.origin, NO_SUCH_ID, { ...session });
      expect(unknown.status).toBe(404);

      // Nothing above cancelled the call or let it through.
      expect(await waitingOf(gw.origin, session)).toEqual([
        { id: approvalId, kept: true, state: "waiting", sendFailure: null },
      ]);
      expect(upstream.requests()).toHaveLength(0);
      expect(gw.logs()).not.toContain(cx.ids.sessionToken);
    },
  );
});

/** One mebibyte: the largest body kept, of a call and of its answer. */
const MIB = 1024 * 1024;

/** A read whose answer carries a secret: GitHub's secret scanning alerts. */
const SECRET_READ: AgentCall = {
  method: "GET",
  path: "/repos/acme/web/secret-scanning/alerts",
};

/**
 * A start whose session reaches GitHub with every permission allowed, so
 * only the secret in an answer asks a person. The provider is the local
 * forward proxy at `proxyUrl`: nothing reaches GitHub.
 */
const startAtGitHub = (cx: Cx, proxyUrl: string) =>
  start(cx, {
    world: {
      withApiKey: true,
      appConnections: [{ provider: "github-app", label: "acme" }],
      connectionPermissions: { service: "allow", tools: [] },
    },
    env: { HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, NO_PROXY: "127.0.0.1" },
    authority: "api.github.com",
  });

/**
 * The one card of a call that waits on its connection: listed as not kept.
 * Returns its id.
 */
const heldCard = async (
  origin: string,
  actor: { workspaceId: string; userId: string },
): Promise<string> => {
  const rows = await vi.waitFor(
    async () => {
      const now = await waitingFor(origin, actor);
      expect(now).toHaveLength(1);
      return now;
    },
    { timeout: 10_000, interval: 100 },
  );
  expect(rows[0]).toMatchObject({
    kept: false,
    state: "waiting",
    sendFailure: null,
  });
  return rows[0]?.id ?? "";
};

/** The held call's own answer, as before kept calls: the service's, on the
 * connection that waited, named as no approval's. */
const expectHeldAnswer = (res: HttpResponse): void => {
  expect(res.status, res.body).toBe(SERVICE_ANSWER.status);
  expect(res.body).toBe(SERVICE_ANSWER.body);
  expect(res.header("x-onecli-approval-id")).toBeUndefined();
};

describe("calls that cannot be kept, of no command, wait on their connection", () => {
  scenario(
    "a body of exactly 1 MiB is kept, and one byte more waits on its connection and is sent whole",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const sized = (bytes: number): AgentCall => ({
        method: "POST",
        path: "/v1/upload",
        headers: { "content-type": "text/plain" },
        body: "x".repeat(bytes),
      });

      const kept = expectPending(await send(route, sized(MIB)), of);
      await doorCancel(gw.origin, kept.approvalId, {
        workspaceId: cx.ids.vault,
        sessionId: cx.ids.session,
      });

      const waiting = await sendAndWait(route, sized(MIB + 1));
      const id = await heldCard(gw.origin, actor);
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, id, actor, "approve");
      expectHeldAnswer(await waiting.answer);
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.body).toHaveLength(MIB + 1);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a body over 1 MiB with no declared length waits on its connection too",
    async (cx) => {
      const { upstream, gw, route, actor } = await start(cx, {
        door: "address",
      });
      const body = "y".repeat(MIB + 1);

      const waiting = await expectWaits(
        postChunked(
          gw.origin,
          route.authority,
          "/v1/upload",
          route.token,
          body,
        ),
        1_000,
      );
      const id = await heldCard(gw.origin, actor);
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, id, actor, "approve");
      expectHeldAnswer(await waiting.answer);
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.body).toHaveLength(MIB + 1);
    },
  );

  scenario(
    "a call sent with X-OneCLI-Keep: false waits on its connection, and its answer comes whole whatever its size",
    async (cx) => {
      const { upstream, gw, route, actor } = await start(cx);
      // More than a kept call's answer may hold.
      upstream.respond({
        status: 200,
        headers: { "content-type": "text/plain" },
        body: "z".repeat(MIB + 1),
      });
      const read: AgentCall = {
        method: "GET",
        path: "/v1/export",
        headers: { "x-onecli-keep": "false" },
      };

      const waiting = await sendAndWait(route, read);
      const id = await heldCard(gw.origin, actor);
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, id, actor, "approve");
      const res = await waiting.answer;
      expect(res.status, res.body.slice(0, 300)).toBe(200);
      expect(res.body).toHaveLength(MIB + 1);
      expect(res.header("x-onecli-approval-id")).toBeUndefined();
      // The header is the gateway's to read: the service never sees it.
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.headers["x-onecli-keep"]).toBeUndefined();
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  for (const [what, call] of [
    [
      "a git smart-HTTP request",
      {
        method: "POST",
        path: "/acme/web.git/git-upload-pack",
        headers: { "content-type": "application/x-git-upload-pack-request" },
        body: "0000",
      },
    ],
    [
      "a Git LFS request",
      {
        method: "POST",
        path: "/acme/web.git/info/lfs/objects/batch",
        headers: { "content-type": "application/vnd.git-lfs+json" },
        body: JSON.stringify({ operation: "download", objects: [] }),
      },
    ],
  ] as const satisfies ReadonlyArray<readonly [string, AgentCall]>) {
    scenario(`${what} waits on its connection`, async (cx) => {
      const { upstream, gw, route, actor } = await start(cx);

      const waiting = await sendAndWait(route, call);
      const id = await heldCard(gw.origin, actor);
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, id, actor, "approve");
      expectHeldAnswer(await waiting.answer);
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.url).toBe(call.path);
      expect(sent?.body).toBe(call.body);
    });
  }

  scenario(
    "a call that goes out with a model provider's key waits on its connection",
    async (cx) => {
      const key = "sk-ant-api03-e2e-kept-calls";
      const { upstream, gw, route, actor } = await start(cx, {
        world: {
          ...WORLD,
          secrets: [
            { type: "anthropic", hostPattern: "127.0.0.1", value: key },
          ],
        },
      });

      const waiting = await sendAndWait(route, {
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "placeholder" },
        body: JSON.stringify({ model: "claude", messages: [] }),
      });
      const id = await heldCard(gw.origin, actor);
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, id, actor, "approve");
      expectHeldAnswer(await waiting.answer);
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.header("x-api-key")).toBe(key);
    },
  );

  scenario(
    "a read whose answer carries a secret waits on its connection",
    async (cx) => {
      const proxy = await startForwardProxy();
      try {
        const { gw, route, actor } = await startAtGitHub(cx, proxy.url);

        const waiting = await sendAndWait(route, SECRET_READ);
        const id = await heldCard(gw.origin, actor);
        expect(proxy.requests()).toEqual([]);

        await decide(gw.origin, id, actor, "approve");
        const res = await waiting.answer;
        expect(res.status, res.body).toBe(200);
        expect(res.header("x-onecli-approval-id")).toBeUndefined();
        expect(proxy.requests().map((seen) => seen.url)).toEqual([
          `http://api.github.com${SECRET_READ.path}`,
        ]);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario(
    "a WebSocket upgrade that needs approval is refused: it neither waits nor is kept",
    async (cx) => {
      const upstream = await cx.upstreamWs();
      await cx.seed(WORLD);
      const gw = await cx.startGateway(WITH_DOORS);

      const res = await websocketUpgrade(gw.origin, {
        authority: upstream.authority,
        path: "/ws/v1/stream",
        token: cx.ids.sessionToken,
        caPath: gw.caPath,
      });
      expect(res.status, res.body).toBe(403);
      expect(res.json()).toMatchObject({
        error: "blocked_by_policy",
        rule_name: "Manual approval required",
      });
      expect(res.header("x-onecli-approval-id")).toBeUndefined();
      expect(
        await waitingFor(gw.origin, {
          workspaceId: cx.ids.vault,
          userId: cx.ids.user,
        }),
      ).toEqual([]);
      expect(upstream.upgrades()).toHaveLength(0);
      expect(upstream.requests()).toHaveLength(0);
    },
  );
});

describe("the gateway sends an approved kept call itself", () => {
  for (const door of DOORS) {
    scenario(
      `by the ${door} door: kept, sent once with the service's key, and collected by the same door`,
      async (cx) => {
        const { upstream, gw, route, actor, session, of } = await start(cx, {
          door,
        });
        const { approvalId } = expectPending(await send(route, CALL), of);
        expect(upstream.requests()).toHaveLength(0);

        await decide(gw.origin, approvalId, actor, "approve");
        const [sent] = await upstream.waitForRequests(1);
        expect(sent?.method).toBe("POST");
        expect(sent?.url).toBe(CALL.path);
        expect(sent?.body).toBe(CALL.body);
        expect(sent?.header("x-test-key")).toBe(SECRET);
        // Never the agent's own credential, whichever door carried it.
        expect(sent?.header("authorization")).toBeUndefined();
        expect(sent?.header("proxy-authorization")).toBeUndefined();
        expect(JSON.stringify(sent?.headers)).not.toContain(
          cx.ids.sessionToken,
        );
        expectNoGatewayHeaders(sent ?? { headers: {} });

        expectServiceAnswer(await send(route, CALL), approvalId);
        expect((await outcomeOf(gw.origin, approvalId, session)).state).toBe(
          "answered",
        );
        expect(upstream.requests()).toHaveLength(1);
      },
    );
  }

  scenario(
    "a header the call's Connection header lists is for the hop: a kept call goes to its service without it",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const call: AgentCall = {
        ...CALL,
        headers: {
          ...CALL.headers,
          connection: "x-hop-only",
          "x-hop-only": "for-the-gateway",
          "x-for-the-service": "yes",
        },
      };
      // The gateway keeps the call without its Connection header, so it
      // keeps it without what that header lists as well.
      const { approvalId } = expectPending(await send(route, call), of);
      await decide(gw.origin, approvalId, actor, "approve");

      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.header("x-for-the-service")).toBe("yes");
      expect(sent?.header("x-hop-only")).toBeUndefined();
      expect(JSON.stringify(sent?.headers)).not.toContain("for-the-gateway");

      // The same call again is the kept one, and gets its answer.
      expectServiceAnswer(await send(route, call), approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "by the address form, the kept answer's links go through the gateway and its cookies are dropped",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx, {
        door: "address",
      });
      upstream.respond({
        status: 302,
        headers: {
          location: "https://cdn.example.net/file?x=1",
          link: `<https://${upstream.authority}/items?page=2>; rel="next"`,
          "set-cookie": "session=abc; Path=/",
        },
        body: "see https://cdn.example.net/file",
      });
      const { approvalId } = expectPending(await send(route, CALL), of);
      await decide(gw.origin, approvalId, actor, "approve");
      await upstream.waitForRequests(1);

      // As an address-form answer on its own connection is given.
      const res = await send(route, CALL);
      expect(res.status, res.body).toBe(302);
      expect(res.header("x-onecli-approval-id")).toBe(approvalId);
      expect(res.header("location")).toBe(
        `${gw.origin}/r/cdn.example.net/file?x=1`,
      );
      expect(res.header("link")).toBe(
        `<${gw.origin}/r/${upstream.authority}/items?page=2>; rel="next"`,
      );
      expect(res.header("set-cookie")).toBeUndefined();
      expect(res.body).toBe("see https://cdn.example.net/file");

      // The API gives the agent the same answer: the same links, no cookie.
      const { answer } = await outcomeOf(gw.origin, approvalId, session);
      expect(answer?.status).toBe(302);
      expect(answer?.headers["location"]).toBe(
        `${gw.origin}/r/cdn.example.net/file?x=1`,
      );
      expect(answer?.headers["link"]).toBe(
        `<${gw.origin}/r/${upstream.authority}/items?page=2>; rel="next"`,
      );
      expect(answer?.headers["set-cookie"]).toBeUndefined();
    },
  );

  scenario(
    "an answer of exactly 1 MiB is kept whole, and one byte more keeps its status only",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const answering = async (bytes: number, n: number) => {
        upstream.respond({
          status: 201,
          headers: { "content-type": "text/plain" },
          body: "z".repeat(bytes),
        });
        const call: AgentCall = { ...CALL, body: JSON.stringify({ n }) };
        const { approvalId } = expectPending(await send(route, call), of);
        await decide(gw.origin, approvalId, actor, "approve");
        return { approvalId, res: await send(route, call) };
      };

      const whole = await answering(MIB, 1);
      expect(whole.res.status).toBe(201);
      expect(whole.res.body).toHaveLength(MIB);
      expect(whole.res.header("x-onecli-approval-id")).toBe(whole.approvalId);

      const { approvalId, res } = await answering(MIB + 1, 2);
      // 403, not a 5xx: a client that resends a 5xx by itself would turn
      // this into a second approval.
      expect(res.status, res.body.slice(0, 300)).toBe(403);
      expect(expectNamesItsError(res)).toBe("approval_answer_too_large");
      expect(res.json()).toMatchObject({
        error: "approval_answer_too_large",
        approval_id: approvalId,
        status: 201,
        message: expect.any(String),
      });
      expect(res.header("x-onecli-approval-id")).toBe(approvalId);
      expect(res.header("x-should-retry")).toBe("false");
      expect(res.header("x-onecli-decision")).toBeUndefined();

      // Answered, with its status and headers and no body.
      const outcome = await outcomeOf(gw.origin, approvalId, session);
      expect(outcome.state).toBe("answered");
      expect(outcome.answer).toMatchObject({
        status: 201,
        body: "",
        bodyKept: false,
      });
      expect(outcome.answer?.headers["content-type"]).toBe("text/plain");
      // The call ran once each. Collecting sent nothing.
      expect(upstream.requests()).toHaveLength(2);
    },
  );

  scenario(
    "an answer that is not text is kept byte for byte, and the outcome door gives it as base64",
    async (cx) => {
      // Every byte value, so nothing that only survives as text passes.
      const bytes = Buffer.from(Array.from({ length: 512 }, (_, i) => i % 256));
      const binary = await startBinaryUpstream(bytes);
      try {
        const { gw, route, actor, session, of } = await start(cx, {
          authority: binary.authority,
        });
        const { approvalId } = expectPending(await send(route, CALL), of);
        await decide(gw.origin, approvalId, actor, "approve");

        const outcome = await settled(gw.origin, approvalId, session);
        expect(outcome.state).toBe("answered");
        expect(outcome.answer).toMatchObject({
          status: 200,
          bodyEncoding: "base64",
          bodyKept: true,
        });
        expect(outcome.answer?.headers["content-type"]).toBe(
          "application/octet-stream",
        );
        expect(
          Buffer.from(outcome.answer?.body ?? "", "base64").equals(bytes),
        ).toBe(true);
      } finally {
        await binary.close();
      }
    },
  );

  scenario(
    "a call that was sent and got no answer settles as unknown, and is never sent again",
    async (cx) => {
      const silent = await startSilentUpstream();
      try {
        const { gw, route, actor, session, of } = await start(cx, {
          env: { GATEWAY_UPSTREAM_HEADER_TIMEOUT_SECS: "2" },
          authority: silent.authority,
        });
        const { approvalId } = expectPending(await send(route, CALL), of);

        await decide(gw.origin, approvalId, actor, "approve");
        // It is being sent until the gateway gives up on an answer. Its
        // card then goes. Not read through the outcome door yet: that read
        // would collect it.
        await vi.waitFor(
          async () => expect(await waitingFor(gw.origin, actor)).toEqual([]),
          { timeout: 15_000, interval: 100 },
        );
        expect(silent.accepts()).toBe(1);

        // A second approval finds nothing to approve, and sends nothing.
        const again = await decide(gw.origin, approvalId, actor, "approve");
        expect(again.status).toBe(404);

        // The same call again is told what became of it. It is not sent.
        const res = await send(route, CALL);
        expect(res.status, res.body).toBe(403);
        expect(expectNamesItsError(res)).toBe("approval_result_unknown");
        expect(res.json()).toMatchObject({
          error: "approval_result_unknown",
          approval_id: approvalId,
          message: expect.any(String),
        });
        expect(res.header("x-onecli-approval-id")).toBe(approvalId);
        expect(res.header("x-should-retry")).toBe("false");
        expect(res.header("x-onecli-decision")).toBeUndefined();
        // Unknown, with no answer.
        const outcome = await outcomeOf(gw.origin, approvalId, session);
        expect(outcome.state).toBe("unknown");

        // Told once, the same call is a new call that waits for a
        // person. Still nothing more went out.
        const fresh = expectPending(await send(route, CALL), of);
        expect(fresh.approvalId).not.toBe(approvalId);
        expect(silent.accepts()).toBe(1);
      } finally {
        await silent.close();
      }
    },
  );

  scenario(
    "a send that is refused at the dial sends nothing: the card waits again as unreachable, and approving again sends it",
    async (cx) => {
      const port = await freePort();
      const { gw, route, actor, session, of } = await start(cx, {
        authority: `127.0.0.1:${String(port)}`,
      });
      const { approvalId } = expectPending(await send(route, CALL), of);

      // The decision is taken. The send comes after it.
      const first = await decide(gw.origin, approvalId, actor, "approve");
      expect(first.status, first.text).toBe(200);
      const unreachable = {
        id: approvalId,
        kept: true,
        state: "waiting",
        sendFailure: "unreachable",
      };
      await vi.waitFor(
        async () =>
          expect(await waitingFor(gw.origin, actor)).toEqual([unreachable]),
        { timeout: 15_000, interval: 100 },
      );
      expect(await waitingOf(gw.origin, session)).toEqual([unreachable]);
      expect((await outcomeOf(gw.origin, approvalId, session)).state).toBe(
        "waiting",
      );
      // The agent's same call is the same card, waiting for a person again.
      expect(expectPending(await send(route, CALL), of).approvalId).toBe(
        approvalId,
      );

      const late = await startUpstreamOn(port, {
        status: 201,
        body: SERVICE_ANSWER.body,
      });
      try {
        const again = await decide(gw.origin, approvalId, actor, "approve");
        expect(again.status, again.text).toBe(200);
        const res = await send(route, CALL);
        expect(res.status, res.body).toBe(201);
        expect(res.body).toBe(SERVICE_ANSWER.body);
        expect(res.header("x-onecli-approval-id")).toBe(approvalId);
        expect(late.bodies()).toEqual([CALL.body]);
      } finally {
        await late.close();
      }
    },
  );

  scenario(
    "a send whose TLS handshake fails sends nothing: the card waits again as unreachable",
    async (cx) => {
      // The tunnel door dials over TLS, and this upstream speaks plain HTTP.
      const plain = await cx.upstream();
      const { gw, route, actor, of } = await start(cx, {
        door: "tunnel",
        authority: plain.authority,
      });
      const { approvalId } = expectPending(await send(route, CALL), of);

      const taken = await decide(gw.origin, approvalId, actor, "approve");
      expect(taken.status, taken.text).toBe(200);
      await vi.waitFor(
        async () =>
          expect(await waitingFor(gw.origin, actor)).toEqual([
            {
              id: approvalId,
              kept: true,
              state: "waiting",
              sendFailure: "unreachable",
            },
          ]),
        { timeout: 15_000, interval: 100 },
      );
      expect(plain.requests()).toHaveLength(0);
    },
  );

  for (const [what, end] of [
    [
      "ended",
      (cx: Cx) =>
        endSession(cx.db.prisma, cx.ids.session).then(() => undefined),
    ],
    [
      "that ran out",
      (cx: Cx) =>
        cx.db.prisma.agentSession
          .update({
            where: { id: cx.ids.session },
            data: { expiresAt: new Date(Date.now() - 1_000) },
          })
          .then(() => undefined),
    ],
  ] as const) {
    scenario(
      `a session ${what} before the approval: nothing is sent, the same call is refused as the session's every call is, and no card is left`,
      async (cx) => {
        const { upstream, gw, route, actor, of } = await start(cx);
        const { approvalId } = expectPending(await send(route, CALL), of);

        await end(cx);
        // At once, before any watch of the gateway's own has let it go.
        const taken = await decide(gw.origin, approvalId, actor, "approve");
        expect(taken.status, taken.text).toBe(200);

        // The session's token is over, so its same call is refused before
        // the gateway looks for a kept call. Nobody is left to collect the
        // refusal the send met: the outcome door answers a live session.
        const res = await send(route, CALL);
        expect(res.status, res.body).toBe(407);
        expect(res.json()).toMatchObject({ error: "unauthenticated" });
        expect(res.header("x-onecli-approval-id")).toBeUndefined();

        await vi.waitFor(
          async () => expect(await waitingFor(gw.origin, actor)).toEqual([]),
          { timeout: 15_000, interval: 100 },
        );
        const late = await decide(gw.origin, approvalId, actor, "approve");
        expect(late.status).toBe(404);
        expect(upstream.requests()).toHaveLength(0);
      },
    );
  }

  for (const [what, change] of [
    [
      "the service taken out of the session",
      (cx: Cx) =>
        unlistFrom(cx.db.prisma, cx.ids.org, cx.ids.session, [
          { secret: `${cx.ids.vault}-sec-0` },
        ]),
    ],
    [
      "the vault's permission for the service taken away",
      (cx: Cx) =>
        cx.db.prisma.policyRuleV2
          .delete({ where: { id: `${cx.ids.vault}-permit-s0` } })
          .then(() => undefined),
    ],
  ] as const) {
    scenario(
      `${what} before the approval: nothing is sent, and the call's answer is approval_no_longer_valid`,
      async (cx) => {
        const { upstream, gw, route, actor, session, of } = await start(cx);
        const { approvalId } = expectPending(await send(route, CALL), of);

        await change(cx);
        await decide(gw.origin, approvalId, actor, "approve");

        // The refusal as the gateway answers it, named as this
        // approval's.
        const res = await send(route, CALL);
        expect(res.status, res.body).toBe(403);
        expect(res.json()).toMatchObject({
          error: "approval_no_longer_valid",
          approval_id: approvalId,
        });
        expect(res.header("x-onecli-decision")).toBe("blocked");
        expect(res.header("x-onecli-approval-id")).toBe(approvalId);
        expect(expectNamesItsError(res)).toBe("approval_no_longer_valid");

        // The refusal is the call's answer.
        const outcome = await outcomeOf(gw.origin, approvalId, session);
        expect(outcome.state).toBe("answered");
        expect(outcome.answer?.status).toBe(403);
        expect(outcome.answer?.body).toContain("approval_no_longer_valid");
        // Not sent without the key either: nothing left the gateway.
        expect(upstream.requests()).toHaveLength(0);
      },
    );
  }
});

/** A read most of the scenes below keep. */
const READ: AgentCall = { method: "GET", path: "/v1/items?page=2" };

/** The answer the stub gives a read. */
const READ_ANSWER = {
  status: 200,
  headers: { "x-service-header": "from-the-service" },
  body: JSON.stringify({ items: ["a", "b"] }),
};

/** The answer is the stub's answer to a read, named as this approval's. */
const expectReadAnswer = (res: HttpResponse, approvalId: string): void => {
  expect(res.status, res.body).toBe(READ_ANSWER.status);
  expect(res.body).toBe(READ_ANSWER.body);
  expect(res.header("x-service-header")).toBe("from-the-service");
  expect(res.header("x-onecli-approval-id")).toBe(approvalId);
};

/**
 * A kept GET or HEAD that was approved and sent, and
 * that its service answered under 400 with the body kept, is read again:
 * the same call sent again gets that same answer every time, until its
 * record runs out. Every other outcome is told once, as before.
 */
describe("an answered read is read again", () => {
  scenario(
    "a session whose service was changed for another account's is never given the first account's answer",
    async (cx) => {
      const other = "sk-e2e-the-other-account";
      const a = { secret: `${cx.ids.vault}-sec-0` };
      const b = { secret: `${cx.ids.vault}-sec-1` };
      const { upstream, gw, route, actor, of } = await start(cx, {
        world: {
          ...WORLD,
          secrets: [
            ...WORLD.secrets,
            {
              hostPattern: "127.0.0.1",
              headerName: "x-test-key",
              value: other,
            },
          ],
        },
      });
      upstream.respond(READ_ANSWER);
      // The session starts with the first account's key alone.
      await unlistFrom(cx.db.prisma, cx.ids.org, cx.ids.session, [b]);
      const kept = expectPending(await send(route, READ), of);
      await decide(gw.origin, kept.approvalId, actor, "approve");
      await upstream.waitForRequests(1);
      expectReadAnswer(await send(route, READ), kept.approvalId);

      // A person takes that key out and adds the other account's.
      await unlistFrom(cx.db.prisma, cx.ids.org, cx.ids.session, [a]);
      await listOn(cx.db.prisma, cx.ids.org, cx.ids.session, [b]);
      await flushVaultCache(gw.origin, cx.ids.apiKey);

      const theirs = { ...READ_ANSWER, body: JSON.stringify({ items: ["c"] }) };
      upstream.respond(theirs);
      const asked = expectPending(await send(route, READ), of);
      expect(asked.approvalId).not.toBe(kept.approvalId);
      expect(upstream.requests()).toHaveLength(1);

      await decide(gw.origin, asked.approvalId, actor, "approve");
      const [, sent] = await upstream.waitForRequests(2);
      expect(sent?.header("x-test-key")).toBe(other);
      const res = await send(route, READ);
      expect(res.body).toBe(theirs.body);
      expect(res.header("x-onecli-approval-id")).toBe(asked.approvalId);
    },
  );

  scenario(
    "a GET that was approved and sent once answers the same call three times in a row, and the service saw one request",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      upstream.respond(READ_ANSWER);
      const { approvalId } = expectPending(await send(route, READ), of);
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, approvalId, actor, "approve");
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.method).toBe("GET");
      expect(sent?.url).toBe(READ.path);
      expect(sent?.header("x-test-key")).toBe(SECRET);

      for (let attempt = 0; attempt < 3; attempt++) {
        expectReadAnswer(await send(route, READ), approvalId);
      }
      // No read asked a person again, and none was sent.
      expect(await waitingFor(gw.origin, actor)).toEqual([]);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a HEAD that was approved and sent once answers the same call three times in a row with its content-length kept",
    async (cx) => {
      const { upstream, gw, route, actor } = await start(cx);
      // As a service answers a HEAD: the length of a body it does not send.
      upstream.respond({
        status: 200,
        headers: {
          "content-length": "4096",
          "x-service-header": "from-the-service",
        },
        body: "",
      });
      const head: AgentCall = { method: "HEAD", path: "/v1/objects/report" };
      // The answer to a HEAD has no body: its headers name the approval.
      const told = await send(route, head);
      expect(told.status).toBe(403);
      expect(told.body).toBe("");
      expect(told.header("x-onecli-error")).toBe("approval_pending");
      const approvalId = told.header("x-onecli-approval-id") ?? "";
      expect(await waitingFor(gw.origin, actor)).toEqual([
        { id: approvalId, kept: true, state: "waiting", sendFailure: null },
      ]);

      await decide(gw.origin, approvalId, actor, "approve");
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.method).toBe("HEAD");

      for (let attempt = 0; attempt < 3; attempt++) {
        const res = await send(route, head);
        expect(res.status, res.body).toBe(200);
        expect(res.body).toBe("");
        expect(res.header("content-length")).toBe("4096");
        expect(res.header("x-service-header")).toBe("from-the-service");
        expect(res.header("x-onecli-approval-id")).toBe(approvalId);
      }
      expect(await waitingFor(gw.origin, actor)).toEqual([]);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "the outcome door says readAgain for it, and reading it by id does not end it",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      upstream.respond(READ_ANSWER);
      const { approvalId } = expectPending(await send(route, READ), of);
      // While it waits it has no answer to read again.
      expect(await outcomeOf(gw.origin, approvalId, session)).toMatchObject({
        state: "waiting",
        readAgain: false,
      });

      await decide(gw.origin, approvalId, actor, "approve");
      const ended = await settled(gw.origin, approvalId, session);
      expect(ended).toMatchObject({
        state: "answered",
        method: "GET",
        readAgain: true,
        answer: {
          status: READ_ANSWER.status,
          body: READ_ANSWER.body,
          bodyKept: true,
        },
      });
      // Read by id again, it says the same thing.
      expect(await outcomeOf(gw.origin, approvalId, session)).toEqual(ended);

      // The read by id told nothing once: the same call still gets it.
      for (let attempt = 0; attempt < 2; attempt++) {
        expectReadAnswer(await send(route, READ), approvalId);
        expect(await outcomeOf(gw.origin, approvalId, session)).toEqual(ended);
      }
      expect(await waitingFor(gw.origin, actor)).toEqual([]);
      expect(upstream.requests()).toHaveLength(1);
    },
  );
});

describe("every other outcome is still told once", () => {
  scenario(
    "a POST answered 200 is told once, its outcome says readAgain false, and the same call again is a new call",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      upstream.respond({ ...SERVICE_ANSWER, status: 200 });
      const { approvalId } = expectPending(await send(route, CALL), of);
      await decide(gw.origin, approvalId, actor, "approve");

      const first = await send(route, CALL);
      expect(first.status, first.body).toBe(200);
      expect(first.body).toBe(SERVICE_ANSWER.body);
      expect(first.header("x-onecli-approval-id")).toBe(approvalId);
      expect(await outcomeOf(gw.origin, approvalId, session)).toMatchObject({
        state: "answered",
        readAgain: false,
        answer: { status: 200, bodyKept: true },
      });

      // Two identical writes are never merged.
      const fresh = expectPending(await send(route, CALL), of);
      expect(fresh.approvalId).not.toBe(approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  for (const status of [404, 500]) {
    scenario(
      `a GET the service answered ${String(status)} is told once, its outcome says readAgain false, and the same call again is a new call`,
      async (cx) => {
        const { upstream, gw, route, actor, session, of } = await start(cx);
        const failure = JSON.stringify({ error: "from-the-service" });
        upstream.respond({ status, body: failure });
        const { approvalId } = expectPending(await send(route, READ), of);
        await decide(gw.origin, approvalId, actor, "approve");

        const first = await send(route, READ);
        expect(first.status, first.body).toBe(status);
        expect(first.body).toBe(failure);
        expect(first.header("x-onecli-approval-id")).toBe(approvalId);
        expect(await outcomeOf(gw.origin, approvalId, session)).toMatchObject({
          state: "answered",
          readAgain: false,
          answer: { status, body: failure, bodyKept: true },
        });

        const fresh = expectPending(await send(route, READ), of);
        expect(fresh.approvalId).not.toBe(approvalId);
        expect(upstream.requests()).toHaveLength(1);
      },
    );
  }

  scenario(
    "a GET the gateway refused as it sent it is told once, and its outcome says readAgain false",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      upstream.respond(READ_ANSWER);
      const { approvalId } = expectPending(await send(route, READ), of);

      // A rule that blocks, added while it waited.
      await cx.db.prisma.policyRuleV2.update({
        where: { id: `${cx.ids.vault}-rule-0` },
        data: { action: "block", requireApproval: false },
      });
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await decide(gw.origin, approvalId, actor, "approve");

      const refused = await send(route, READ);
      expect(refused.status, refused.body).toBe(403);
      expect(refused.header("x-onecli-error")).toBe("blocked_by_policy");
      expect(refused.header("x-onecli-approval-id")).toBe(approvalId);
      // OneCLI's own refusal, not the service's answer: never read again.
      const ended = await outcomeOf(gw.origin, approvalId, session);
      expect(ended).toMatchObject({ state: "answered", readAgain: false });
      expect(ended.answer?.status).toBe(403);

      // Told once: after that it is a new call, which the rule blocks.
      const again = await send(route, READ);
      expect(again.status, again.body).toBe(403);
      expect(again.header("x-onecli-error")).toBe("blocked_by_policy");
      expect(again.header("x-onecli-approval-id")).toBeUndefined();
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a GET a person denied is told once, and its outcome says readAgain false",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      upstream.respond(READ_ANSWER);
      const { approvalId } = expectPending(await send(route, READ), of);
      await decide(gw.origin, approvalId, actor, "deny");

      const told = await send(route, READ);
      expect(told.status, told.body).toBe(403);
      expect(told.json()).toMatchObject({
        error: "manual_approval_denied",
        approval_id: approvalId,
      });
      expect(await outcomeOf(gw.origin, approvalId, session)).toMatchObject({
        state: "denied",
        readAgain: false,
      });

      const fresh = expectPending(await send(route, READ), of);
      expect(fresh.approvalId).not.toBe(approvalId);
      expect(upstream.requests()).toHaveLength(0);
    },
  );
});

/**
 * The agent drops the kept answer of a read that is
 * read again, by the cancel door or by naming it in `X-OneCLI-Replaces`.
 * The same call sent again is then a new call.
 */
describe("dropping the kept answer of a read", () => {
  /** A GET that was approved, sent and answered, and is read again. */
  const answeredRead = async (cx: Cx) => {
    const started = await start(cx);
    const { upstream, gw, route, actor, session, of } = started;
    upstream.respond(READ_ANSWER);
    const { approvalId } = expectPending(await send(route, READ), of);
    await decide(gw.origin, approvalId, actor, "approve");
    await upstream.waitForRequests(1);
    expectReadAnswer(await send(route, READ), approvalId);
    expect(await outcomeOf(gw.origin, approvalId, session)).toMatchObject({
      state: "answered",
      readAgain: true,
    });
    return { ...started, approvalId };
  };

  scenario(
    "the cancel door drops it once, its record still reads as answered, and the same GET again is a new call",
    async (cx) => {
      const { upstream, gw, route, actor, session, of, approvalId } =
        await answeredRead(cx);

      const dropped = await doorCancel(gw.origin, approvalId, { ...session });
      expect(dropped.status, dropped.text).toBe(200);
      expect(dropped.body).toEqual({ cancelled: "dropped" });
      const already = await doorCancel(gw.origin, approvalId, { ...session });
      expect(already.status, already.text).toBe(200);
      expect(already.body).toEqual({ cancelled: "already" });

      // It was sent and answered: it never reads as cancelled, and its
      // answer still reads by id.
      expect(await outcomeOf(gw.origin, approvalId, session)).toMatchObject({
        state: "answered",
        readAgain: false,
        answer: { status: READ_ANSWER.status, body: READ_ANSWER.body },
      });
      // A drop is not a cancel: no audit row.
      expect(await recordedCancels(cx)).toEqual([]);

      const fresh = expectPending(await send(route, READ), of);
      expect(fresh.approvalId).not.toBe(approvalId);
      expect((await waitingFor(gw.origin, actor)).map((row) => row.id)).toEqual(
        [fresh.approvalId],
      );
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "the cancel door still answers 409 for an answered POST, which has no answer to drop",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      upstream.respond({ ...SERVICE_ANSWER, status: 200 });
      const { approvalId } = expectPending(await send(route, CALL), of);
      await decide(gw.origin, approvalId, actor, "approve");
      const before = await settled(gw.origin, approvalId, session);
      expect(before).toMatchObject({ state: "answered", readAgain: false });

      const res = await doorCancel(gw.origin, approvalId, { ...session });
      expect(res.status, res.text).toBe(409);
      expect(await outcomeOf(gw.origin, approvalId, session)).toEqual(before);
      expect(await recordedCancels(cx)).toEqual([]);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "the same GET that names it in X-OneCLI-Replaces is a new call at once, and the header is never sent",
    async (cx) => {
      const { upstream, gw, route, actor, session, of, approvalId } =
        await answeredRead(cx);

      const fresh = expectPending(
        await send(route, {
          ...READ,
          headers: { "x-onecli-replaces": approvalId },
        }),
        of,
      );
      expect(fresh.approvalId).not.toBe(approvalId);
      expect(upstream.requests()).toHaveLength(1);
      // The old record still reads by id, and is read again no longer.
      expect(await outcomeOf(gw.origin, approvalId, session)).toMatchObject({
        state: "answered",
        readAgain: false,
      });
      // The same GET without the header is the new call too, not the old
      // answer.
      expect(expectPending(await send(route, READ), of).approvalId).toBe(
        fresh.approvalId,
      );

      await decide(gw.origin, fresh.approvalId, actor, "approve");
      const sent = await upstream.waitForRequests(2);
      expectNoGatewayHeaders(sent[1] ?? { headers: {} });
      expectReadAnswer(await send(route, READ), fresh.approvalId);
      expect(upstream.requests()).toHaveLength(2);
    },
  );
});

/** The command line the runs below say. */
const COMMAND = "aws s3 cp s3://acme/q4.csv .";

const encoded = encodedCommand;

/** The two words of a proxy user name that say a run of `COMMAND`. */
const runWords = (run: string, command = COMMAND): string =>
  wordsOfRun(run, command);

/**
 * `call` as one run of a command makes it: the proxy user name says the run
 * on the proxy and the tunnel, and two request headers say it in the
 * address form, where there is no user name.
 */
const inRun = (
  route: Route,
  call: AgentCall,
  run: string,
  command = COMMAND,
): [Route, AgentCall] =>
  route.door === "address"
    ? [
        route,
        {
          ...call,
          headers: {
            ...call.headers,
            "x-onecli-run": run,
            "x-onecli-command": encoded(command),
          },
        },
      ]
    : [{ ...route, user: runWords(run, command) }, call];

/** The service's own answer on the connection that asked, named as no
 * approval's: the call went straight through. */
const expectWentThrough = (
  res: HttpResponse,
  answer = SERVICE_ANSWER,
): void => {
  expect(res.status, res.body).toBe(answer.status);
  expect(res.body).toBe(answer.body);
  expect(res.header("x-onecli-approval-id")).toBeUndefined();
};

/**
 * A command run with `onecli exec` says, with every call, which run of it
 * the call belongs to and its command line. The card of such a call shows
 * the line, and a person can approve the whole command: nothing is sent,
 * and the calls of one run of it to that service then go without asking.
 */
describe("a whole command a person approves", () => {
  for (const door of DOORS) {
    scenario(
      `through the ${door}, approving a command sends nothing, the command run again goes through, and the run after that asks again`,
      async (cx) => {
        const { upstream, gw, route, actor, session, of } = await start(cx, {
          door,
        });
        const other: AgentCall = { ...CALL, path: "/v1/other" };

        const asked = expectPending(
          await send(...inRun(route, CALL, runId(1))),
          of,
        );
        expect(await commandsWaiting(gw.origin, actor)).toEqual({
          [asked.approvalId]: COMMAND,
        });

        const decided = await decide(
          gw.origin,
          asked.approvalId,
          actor,
          "approve_command",
        );
        expect(decided.status, decided.text).toBe(200);
        expect(await waitingFor(gw.origin, actor)).toEqual([]);
        expect(upstream.requests()).toHaveLength(0);
        const ended = await outcomeOf(gw.origin, asked.approvalId, session);
        expect(ended.state).toBe("command_approved");

        // The command run again: the call that asked and another both go.
        expectWentThrough(await send(...inRun(route, CALL, runId(2))));
        expectWentThrough(await send(...inRun(route, other, runId(2))));
        const sent = await upstream.waitForRequests(2);
        for (const one of sent) {
          expectNoGatewayHeaders(one);
          expect(one.header("x-onecli-run")).toBeUndefined();
          expect(one.header("x-onecli-command")).toBeUndefined();
          expect(one.header("proxy-authorization")).toBeUndefined();
        }
        expect(await waitingFor(gw.origin, actor)).toEqual([]);

        // Run a third time, it asks again, and the second run goes on.
        const again = expectPending(
          await send(...inRun(route, CALL, runId(3))),
          of,
        );
        expect(again.approvalId).not.toBe(asked.approvalId);
        expectWentThrough(await send(...inRun(route, other, runId(2))));
        expect(upstream.requests()).toHaveLength(3);
      },
    );
  }

  scenario(
    "a command approved on a read lets its reads through, and its first change asks a person",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      upstream.respond(READ_ANSWER);

      // One run asks for a read and for a change before anybody answers.
      const read = expectPending(
        await send(...inRun(route, READ, runId(1))),
        of,
      );
      const change = expectPending(
        await send(...inRun(route, CALL, runId(1))),
        of,
      );
      await decide(gw.origin, read.approvalId, actor, "approve_command");

      // The change the person did not see still waits for its own answer.
      expect((await outcomeOf(gw.origin, read.approvalId, session)).state).toBe(
        "command_approved",
      );
      expect(await waitingFor(gw.origin, actor)).toEqual([
        {
          id: change.approvalId,
          kept: true,
          state: "waiting",
          sendFailure: null,
        },
      ]);

      expectWentThrough(
        await send(...inRun(route, READ, runId(2))),
        READ_ANSWER,
      );
      const asksAgain = expectPending(
        await send(...inRun(route, { ...CALL, path: "/v1/other" }, runId(2))),
        of,
      );
      expect(asksAgain.approvalId).not.toBe(change.approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "approving a command ends that command's waiting calls of that session, and no other call",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const second = await secondSession(cx, route);
      const numbered = (n: number): AgentCall => ({
        ...CALL,
        body: JSON.stringify({ n }),
      });
      const keep = async (
        to: Route,
        call: AgentCall,
        run: string,
        line?: string,
      ) =>
        expectPending(
          await send(...inRun(to, call, run, line)),
          to === route ? of : second.of,
        ).approvalId;

      const asked = await keep(route, numbered(1), runId(1));
      const sameRun = await keep(route, numbered(2), runId(1));
      const earlierRun = await keep(route, numbered(3), runId(9));
      const otherCommand = await keep(
        route,
        numbered(4),
        runId(1),
        "aws s3 ls",
      );
      const otherSession = await keep(second.route, numbered(5), runId(1));
      const noCommand = expectPending(
        await send(route, numbered(6)),
        of,
      ).approvalId;

      await decide(gw.origin, asked, actor, "approve_command");
      for (const id of [asked, sameRun, earlierRun]) {
        expect((await outcomeOf(gw.origin, id, session)).state, id).toBe(
          "command_approved",
        );
      }
      const waiting = (await waitingFor(gw.origin, actor)).map((row) => row.id);
      expect(waiting.sort()).toEqual(
        [otherCommand, otherSession, noCommand].sort(),
      );
      expect(upstream.requests()).toHaveLength(0);

      // The other session's same command is not let through by it either.
      const stillAsks = expectPending(
        await send(...inRun(second.route, numbered(7), runId(2))),
        second.of,
      );
      expect(stillAsks.approvalId).not.toBe(otherSession);
    },
  );

  scenario(
    "a command approved with one service asks again when it uses another",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx, {
        world: {
          ...WORLD,
          secrets: [
            {
              name: "Staging key",
              hostPattern: "127.0.0.1",
              headerName: "x-test-key",
              value: "staging-value",
            },
            {
              name: "Prod key",
              hostPattern: "127.0.0.1",
              headerName: "x-test-key",
              value: "prod-value",
            },
          ],
        },
      });
      const [staging, prod] = [0, 1].map(
        (n) => `service-${cx.ids.vault}-sec-${String(n)}`,
      );
      // The words of a name are read in any order.
      const withStaging = (run: string): Route => ({
        ...route,
        user: `${staging}.${runWords(run)}`,
      });
      const withProd = (run: string): Route => ({
        ...route,
        user: `${runWords(run)}.${prod}`,
      });

      const asked = expectPending(await send(withStaging(runId(1)), CALL), of);
      await decide(gw.origin, asked.approvalId, actor, "approve_command");

      // The same run, with the other service: a person is asked.
      const other = expectPending(await send(withProd(runId(2)), CALL), of);
      expect(other.approvalId).not.toBe(asked.approvalId);
      expectWentThrough(await send(withStaging(runId(2)), CALL));
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.header("x-test-key")).toBe("staging-value");
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a call sent with X-OneCLI-Keep: false waits on its connection though it has a command, goes on when its command is approved, the rest of its run does not wait, and the next run asks again",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const waits: AgentCall = {
        ...LARGE,
        headers: { ...LARGE.headers, "x-onecli-keep": "false" },
      };

      const waiting = await sendAndWait(...inRun(route, waits, runId(1)));
      const id = await heldCard(gw.origin, actor);
      expect(await commandsWaiting(gw.origin, actor)).toEqual({
        [id]: COMMAND,
      });
      expect(await stoppedForCommand(gw.origin, actor)).toEqual([]);
      expect(upstream.requests()).toHaveLength(0);

      const decided = await decide(gw.origin, id, actor, "approve_command");
      expect(decided.status, decided.text).toBe(200);
      expectWentThrough(await waiting.answer);
      expectWentThrough(await send(...inRun(route, waits, runId(1))));
      expect(upstream.requests()).toHaveLength(2);

      // The approval was for the run that waited, and that run has it:
      // the command run again asks a person.
      const next = expectPending(
        await send(...inRun(route, CALL, runId(2))),
        of,
      );
      expect(next.approvalId).not.toBe(id);
      expect(upstream.requests()).toHaveLength(2);
    },
  );

  scenario(
    "approving the command of a call that is already being sent decides nothing: 410, and the command run again asks a person",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      upstream.respond({ ...SERVICE_ANSWER, delayMs: 1_500 });
      const asked = expectPending(
        await send(...inRun(route, CALL, runId(1))),
        of,
      );
      await decide(gw.origin, asked.approvalId, actor, "approve");
      await upstream.waitForRequests(1);

      const late = await decide(
        gw.origin,
        asked.approvalId,
        actor,
        "approve_command",
      );
      expect(late.status, late.text).toBe(410);
      expect(late.body).toEqual({ error: "approval_expired" });

      // The call the person approved is the one call sent. No run of the
      // command was approved with it.
      expectServiceAnswer(
        await send(...inRun(route, CALL, runId(1))),
        asked.approvalId,
      );
      const next = expectPending(
        await send(...inRun(route, { ...CALL, path: "/v1/other" }, runId(2))),
        of,
      );
      expect(next.approvalId).not.toBe(asked.approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a command line that differs only in its spaces is another command, though its card shows the same line",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const spaced = COMMAND.replace(" ", "  ");
      const other: AgentCall = { ...CALL, path: "/v1/other" };
      const asked = expectPending(
        await send(...inRun(route, CALL, runId(1))),
        of,
      );
      await decide(gw.origin, asked.approvalId, actor, "approve_command");

      const differs = expectPending(
        await send(...inRun(route, other, runId(2), spaced)),
        of,
      );
      expect(await commandsWaiting(gw.origin, actor)).toEqual({
        [differs.approvalId]: COMMAND,
      });
      expect(upstream.requests()).toHaveLength(0);

      // The line that was approved still has its one run. Another call
      // shows it: the one above waits on its own card, whoever sends it.
      expectWentThrough(
        await send(...inRun(route, { ...CALL, path: "/v1/third" }, runId(3))),
      );
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a rule that refuses a call refuses it inside an approved command too",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx, {
        world: {
          ...WORLD,
          rules: [
            {
              name: "never-delete",
              action: "block" as const,
              targets: [
                { hostPattern: "127.0.0.1", pathPattern: "/v1/delete" },
              ],
            },
            ASKS_FOR_STUB,
          ],
        },
      });
      const asked = expectPending(
        await send(...inRun(route, CALL, runId(1))),
        of,
      );
      await decide(gw.origin, asked.approvalId, actor, "approve_command");

      const refused = await send(
        ...inRun(route, { ...CALL, path: "/v1/delete" }, runId(2)),
      );
      expect(refused.status, refused.body).toBe(403);
      expect(refused.header("x-onecli-error")).toBe("blocked_by_policy");
      expectWentThrough(await send(...inRun(route, CALL, runId(2))));
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "approving the command of a call that belongs to none decides nothing: 409 no_command, and the call still waits",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const { approvalId } = expectPending(await send(route, CALL), of);
      expect(await commandsWaiting(gw.origin, actor)).toEqual({
        [approvalId]: null,
      });

      const refused = await decide(
        gw.origin,
        approvalId,
        actor,
        "approve_command",
      );
      expect(refused.status, refused.text).toBe(409);
      expect(refused.body).toEqual({ error: "no_command" });
      expect(await waitingFor(gw.origin, actor)).toEqual([
        { id: approvalId, kept: true, state: "waiting", sendFailure: null },
      ]);

      await decide(gw.origin, approvalId, actor, "approve");
      expectServiceAnswer(await send(route, CALL), approvalId);
      expect(upstream.requests()).toHaveLength(1);
    },
  );

  scenario(
    "a name that says half a run, or a word that does not read, says no command",
    async (cx) => {
      const { gw, route, actor, of } = await start(cx);
      const names = [
        `run-${runId(1)}`,
        `cmd-${encoded(COMMAND)}`,
        `run-short.cmd-${encoded(COMMAND)}`,
        `run-${runId(1)}.cmd-not base64`,
        `run-${runId(1)}.cmd-${encoded("x".repeat(513))}`,
        `${runWords(runId(1))}.x`,
        "hold",
      ];
      const ids: string[] = [];
      for (const [n, user] of names.entries()) {
        const res = await send(
          { ...route, user },
          { ...CALL, body: JSON.stringify({ n }) },
        );
        ids.push(expectPending(res, of).approvalId);
      }
      expect(await commandsWaiting(gw.origin, actor)).toEqual(
        Object.fromEntries(ids.map((id) => [id, null])),
      );
    },
  );

  scenario(
    "the request log names the approval and the person behind each call of an approved command, and no log holds the command",
    async (cx) => {
      const { gw, route, actor, of } = await start(cx);
      const asked = expectPending(
        await send(...inRun(route, CALL, runId(1))),
        of,
      );
      const opened = await logRow(cx, asked.approvalId, "approval_pending");
      await decide(gw.origin, asked.approvalId, actor, "approve_command");

      // The call that asked was not sent: its row closes as approved, with
      // the status it opened with.
      const closed = await logRow(cx, asked.approvalId, "approval_approved");
      expect(closed.id).toBe(opened.id);
      expect(closed.status).toBe(opened.status);
      expect(closed.extra.approved_by).toBe(cx.ids.user);

      expectWentThrough(await send(...inRun(route, CALL, runId(2))));
      const rows = await vi.waitFor(
        async () => {
          const now = await logRows(cx, asked.approvalId);
          expect(now).toHaveLength(2);
          return now;
        },
        { timeout: 10_000, interval: 100 },
      );
      const through = rows.find((row) => row.id !== opened.id);
      expect(through?.status).toBe(SERVICE_ANSWER.status);
      expect(through?.extraData).toMatchObject({
        decision: "approval_approved",
        approved_by: cx.ids.user,
      });

      const logged = JSON.stringify(
        await cx.db.prisma.requestLog.findMany({
          where: { agentSessionId: cx.ids.session },
        }),
      );
      for (const text of [logged, gw.logs()]) {
        expect(text).not.toContain(COMMAND);
        expect(text).not.toContain(encoded(COMMAND));
      }
    },
  );
});

/** A call with a body one byte larger than the gateway keeps. */
const LARGE: AgentCall = {
  method: "POST",
  path: "/v1/upload",
  headers: { "content-type": "text/plain" },
  body: "x".repeat(MIB + 1),
};

/**
 * A call of a command that the gateway cannot keep does not wait on its
 * connection. It stops at once like a kept call, with a card that has no
 * call behind it. Nothing can send it, so a person approves its whole
 * command or denies it, and the command run again sends the call.
 */
describe("a call of a command that cannot be kept", () => {
  for (const door of DOORS) {
    scenario(
      `through the ${door}, it stops at once, only its command can be approved, and the command run again sends it`,
      async (cx) => {
        const { upstream, gw, route, actor, session, of } = await start(cx, {
          door,
        });

        const stopped = await send(...inRun(route, LARGE, runId(1)));
        const asked = expectPending(stopped, of);
        expect(stopped.json()).toMatchObject({
          message: expect.stringContaining("OneCLI could not keep this call"),
        });
        expect(Number(asked.expiresAt) - Date.now()).toBeGreaterThan(
          KEEP_MS - 60_000,
        );
        expect(await waitingFor(gw.origin, actor)).toEqual([
          {
            id: asked.approvalId,
            kept: true,
            state: "waiting",
            sendFailure: null,
          },
        ]);
        expect(await stoppedForCommand(gw.origin, actor)).toEqual([
          asked.approvalId,
        ]);
        expect(await commandsWaiting(gw.origin, actor)).toEqual({
          [asked.approvalId]: COMMAND,
        });

        // Sent again before anybody answered, in this run or the next: the
        // card it has.
        for (const run of [runId(1), runId(2)]) {
          const again = expectPending(
            await send(...inRun(route, LARGE, run)),
            of,
          );
          expect(again.approvalId).toBe(asked.approvalId);
        }
        expect(await waitingFor(gw.origin, actor)).toHaveLength(1);

        // Nothing of the call is stored, so approving the call itself
        // decides nothing.
        const refused = await decide(
          gw.origin,
          asked.approvalId,
          actor,
          "approve",
        );
        expect(refused.status, refused.text).toBe(409);
        expect(refused.body).toEqual({ error: "command_only" });
        expect(
          (await outcomeOf(gw.origin, asked.approvalId, session)).state,
        ).toBe("waiting");

        const decided = await decide(
          gw.origin,
          asked.approvalId,
          actor,
          "approve_command",
        );
        expect(decided.status, decided.text).toBe(200);
        expect(await waitingFor(gw.origin, actor)).toEqual([]);
        expect(upstream.requests()).toHaveLength(0);
        expect(
          (await outcomeOf(gw.origin, asked.approvalId, session)).state,
        ).toBe("command_approved");

        // The command run again sends the call, whole.
        expectWentThrough(await send(...inRun(route, LARGE, runId(2))));
        const [sent] = await upstream.waitForRequests(1);
        expect(sent?.body).toHaveLength(MIB + 1);
        expectNoGatewayHeaders(sent ?? { headers: {} });

        // And the run after that asks again, the same way.
        const next = expectPending(
          await send(...inRun(route, LARGE, runId(3))),
          of,
        );
        expect(next.approvalId).not.toBe(asked.approvalId);
        expect(await stoppedForCommand(gw.origin, actor)).toEqual([
          next.approvalId,
        ]);
        expect(upstream.requests()).toHaveLength(1);
      },
    );
  }

  scenario(
    "a read whose answer carries a secret belongs to no command: in a run it still waits on its connection, and only that call can be approved",
    async (cx) => {
      const proxy = await startForwardProxy();
      try {
        const { gw, route, actor } = await startAtGitHub(cx, proxy.url);

        const waiting = await sendAndWait(
          ...inRun(route, SECRET_READ, runId(1)),
        );
        const id = await heldCard(gw.origin, actor);
        expect(await commandsWaiting(gw.origin, actor)).toEqual({ [id]: null });
        expect(await stoppedForCommand(gw.origin, actor)).toEqual([]);

        const refused = await decide(gw.origin, id, actor, "approve_command");
        expect(refused.status, refused.text).toBe(409);
        expect(refused.body).toEqual({ error: "no_command" });
        expect(proxy.requests()).toEqual([]);

        await decide(gw.origin, id, actor, "approve");
        const res = await waiting.answer;
        expect(res.status, res.body).toBe(200);
        expect(proxy.requests()).toHaveLength(1);
      } finally {
        await proxy.close();
      }
    },
  );

  scenario(
    "a body over 1 MiB with no declared length stops at once too",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx, {
        door: "address",
      });
      const stopped = await postChunked(
        gw.origin,
        route.authority,
        "/v1/upload",
        route.token,
        "y".repeat(MIB + 1),
        { "x-onecli-run": runId(1), "x-onecli-command": encoded(COMMAND) },
      );
      const asked = expectPending(stopped, of);
      expect(await stoppedForCommand(gw.origin, actor)).toEqual([
        asked.approvalId,
      ]);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  for (const [what, call] of [
    [
      "a Git LFS request",
      {
        method: "POST",
        path: "/acme/web.git/info/lfs/objects/batch",
        headers: { "content-type": "application/vnd.git-lfs+json" },
        body: JSON.stringify({ operation: "upload", objects: [] }),
      },
    ],
    [
      "a call that goes out with a model provider's key",
      {
        method: "POST",
        path: "/v1/messages",
        headers: { "x-api-key": "placeholder" },
        body: JSON.stringify({ model: "claude", messages: [] }),
      },
    ],
  ] as const satisfies ReadonlyArray<readonly [string, AgentCall]>) {
    scenario(`${what} stops at once for its command`, async (cx) => {
      const key = "sk-ant-api03-e2e-kept-calls";
      const { upstream, gw, route, actor, of } = await start(cx, {
        world: {
          ...WORLD,
          secrets: [
            { type: "anthropic", hostPattern: "127.0.0.1", value: key },
          ],
        },
      });

      const asked = expectPending(
        await send(...inRun(route, call, runId(1))),
        of,
      );
      expect(await stoppedForCommand(gw.origin, actor)).toEqual([
        asked.approvalId,
      ]);
      expect(upstream.requests()).toHaveLength(0);

      await decide(gw.origin, asked.approvalId, actor, "approve_command");
      expectWentThrough(await send(...inRun(route, call, runId(2))));
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.url).toBe(call.path);
      expect(sent?.body).toBe(call.body);
      expect(sent?.header("x-api-key")).toBe(key);
    });
  }

  scenario(
    "a person denies it: the same call sent again is told so once, and after that it asks anew",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const asked = expectPending(
        await send(...inRun(route, LARGE, runId(1))),
        of,
      );

      const decided = await decide(gw.origin, asked.approvalId, actor, "deny");
      expect(decided.status, decided.text).toBe(200);
      expect(await waitingFor(gw.origin, actor)).toEqual([]);

      const told = await send(...inRun(route, LARGE, runId(2)));
      expect(told.status, told.body).toBe(403);
      expect(told.json()).toMatchObject({
        error: "manual_approval_denied",
        approval_id: asked.approvalId,
      });
      expect(
        (await outcomeOf(gw.origin, asked.approvalId, session)).state,
      ).toBe("denied");

      const anew = expectPending(
        await send(...inRun(route, LARGE, runId(2))),
        of,
      );
      expect(anew.approvalId).not.toBe(asked.approvalId);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "its agent cancels it: it ends as cancelled, and sent again it is a new call",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      const asked = expectPending(
        await send(...inRun(route, LARGE, runId(1))),
        of,
      );

      const cancelled = await doorCancel(gw.origin, asked.approvalId, {
        ...session,
      });
      expect(cancelled.status, cancelled.text).toBe(200);
      expect(cancelled.body).toEqual({ cancelled: "now" });
      expect(await waitingFor(gw.origin, actor)).toEqual([]);
      expect(
        (await outcomeOf(gw.origin, asked.approvalId, session)).state,
      ).toBe("cancelled");

      const anew = expectPending(
        await send(...inRun(route, LARGE, runId(1))),
        of,
      );
      expect(anew.approvalId).not.toBe(asked.approvalId);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "it counts among its session's waiting calls: with 50 waiting the next one is refused, kept or not",
    async (cx) => {
      const { upstream, gw, route, actor, of } = await start(cx);
      const numbered = (n: number): AgentCall => ({
        ...CALL,
        body: JSON.stringify({ n }),
      });
      // 49 kept calls and one that is not: 50 wait.
      const kept = await Promise.all(
        Array.from({ length: 49 }, (_, n) =>
          send(...inRun(route, numbered(n), runId(1))),
        ),
      );
      for (const res of kept) expectPending(res, of);
      const stopped = expectPending(
        await send(...inRun(route, LARGE, runId(1))),
        of,
      );
      expect(await stoppedForCommand(gw.origin, actor)).toEqual([
        stopped.approvalId,
      ]);

      for (const call of [{ ...LARGE, path: "/v1/upload/2" }, numbered(49)]) {
        const full = await send(...inRun(route, call, runId(1)));
        expect(full.status, full.body).toBe(429);
        expect(expectNamesItsError(full)).toBe("too_many_pending_approvals");
      }
      expect(await waitingFor(gw.origin, actor)).toHaveLength(50);
      expect(upstream.requests()).toHaveLength(0);
    },
  );
});

/**
 * The request-log row of a call its agent cancelled
 * or replaced says so, which Activity reads as "Cancelled". Nothing was
 * sent and no answer was given, so the row keeps the status it opened with.
 */
describe("the request log of a kept call its agent cancelled", () => {
  scenario(
    "a call cancelled by the door and a call replaced each close their own row as approval_cancelled, with the status it opened with",
    async (cx) => {
      const { upstream, gw, route, session, of } = await start(cx);

      const cancelled = expectPending(await send(route, CALL), of);
      const opened = await logRow(cx, cancelled.approvalId, "approval_pending");
      expect(opened.status).toBe(202);
      await doorCancel(gw.origin, cancelled.approvalId, { ...session });
      const closed = await logRow(
        cx,
        cancelled.approvalId,
        "approval_cancelled",
      );
      expect(closed.id).toBe(opened.id);
      expect(closed.status).toBe(202);
      // Nobody decided it.
      expect(closed.extra.approved_by).toBeUndefined();

      const other: AgentCall = { ...CALL, body: JSON.stringify({ n: 2 }) };
      const old = expectPending(await send(route, other), of);
      const oldOpened = await logRow(cx, old.approvalId, "approval_pending");
      const revised: AgentCall = {
        ...CALL,
        headers: { ...CALL.headers, "x-onecli-replaces": old.approvalId },
        body: JSON.stringify({ n: 3 }),
      };
      const fresh = expectPending(await send(route, revised), of);
      const replaced = await logRow(cx, old.approvalId, "approval_cancelled");
      expect(replaced.id).toBe(oldOpened.id);
      expect(replaced.status).toBe(202);
      expect(replaced.extra.approved_by).toBeUndefined();
      // The call that replaced it has a row of its own, still open.
      const freshRow = await logRow(cx, fresh.approvalId, "approval_pending");
      expect(freshRow.id).not.toBe(oldOpened.id);

      // Three calls, three rows, and nothing was sent.
      expect(
        await cx.db.prisma.requestLog.count({
          where: { agentSessionId: cx.ids.session },
        }),
      ).toBe(3);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "dropping the kept answer of a read leaves its row as approved: a call that was sent never reads as cancelled",
    async (cx) => {
      const { upstream, gw, route, actor, session, of } = await start(cx);
      upstream.respond(READ_ANSWER);
      const { approvalId } = expectPending(await send(route, READ), of);
      await decide(gw.origin, approvalId, actor, "approve");
      await settled(gw.origin, approvalId, session);
      const sent = await logRow(cx, approvalId, "approval_approved");

      const dropped = await doorCancel(gw.origin, approvalId, { ...session });
      expect(dropped.body, dropped.text).toEqual({ cancelled: "dropped" });
      // The log's writer is asynchronous: give a wrong write time to land.
      await new Promise((r) => setTimeout(r, 1_000));
      const after = await logRow(cx, approvalId, "approval_approved");
      expect(after.id).toBe(sent.id);
      expect(after.status).toBe(READ_ANSWER.status);
      expect(upstream.requests()).toHaveLength(1);
    },
  );
});

/**
 * A call that waits on its connection is cancelled by its agent going
 * away: nothing is left for a person to answer, and the call's row says
 * cancelled, as a kept call's does.
 */
describe("the request log of a waiting call whose agent went away", () => {
  scenario(
    "an agent that hangs up while its call waits leaves nothing waiting, and the call's row closes as approval_cancelled",
    async (cx) => {
      const { upstream, gw, route, actor } = await start(cx, {
        door: "address",
      });
      const hangUp = sendToHangUp(route, {
        ...CALL,
        headers: { ...CALL.headers, "x-onecli-keep": "false" },
      });
      const held = await vi.waitFor(async () => {
        const [row, ...others] = await waitingFor(gw.origin, actor);
        expect(others).toEqual([]);
        if (row === undefined) throw new Error("the call does not wait yet");
        return row;
      });
      expect(held.kept).toBe(false);

      hangUp();
      const closed = await logRow(cx, held.id, "approval_cancelled");
      expect(closed.status).toBe(202);
      // Nobody decided it.
      expect(closed.extra.approved_by).toBeUndefined();
      expect(await waitingFor(gw.origin, actor)).toEqual([]);
      expect(upstream.requests()).toHaveLength(0);
    },
  );
});
