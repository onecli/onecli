import { describe, expect } from "vitest";

import {
  ASKS_FOR_STUB,
  KEEP_MS,
  WITH_DOORS,
  decide,
  expectPending,
  outcomeOf,
  send,
  sendAndWait,
  waitingFor,
  type AgentCall,
  type Route,
} from "../src/kept.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * The times an approval runs on, as shipped: a kept call can be approved
 * for 15 minutes, and a call that cannot be kept waits 180 seconds on its
 * own connection. The gateway has no setting that shortens any of them, so
 * these scenes wait them out.
 *
 * Opt in with E2E_APPROVAL_EXPIRATION=1: together they add about twenty
 * minutes to a run. A client here waits longer than the gateway does, so
 * what a scene reads is the gateway's own answer.
 */

const WORLD = {
  withApiKey: true,
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: "k-1" },
  ],
  rules: [ASKS_FOR_STUB],
};

const CALL: AgentCall = {
  method: "POST",
  path: "/v1/send",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ text: "Review me" }),
};

/** How long the connection of a held call waits. */
const CONNECTION_WAIT_MS = 180_000;

const start = async (cx: Cx) => {
  const upstream = await cx.upstream();
  await cx.seed(WORLD);
  const gw = await cx.startGateway(WITH_DOORS);
  const route: Route = {
    gw,
    authority: upstream.authority,
    token: cx.ids.sessionToken,
    door: "proxy",
  };
  const actor = { workspaceId: cx.ids.vault, userId: cx.ids.user };
  const session = { workspaceId: cx.ids.vault, sessionId: cx.ids.session };
  const of = { vault: cx.ids.vault, session: cx.ids.session };
  return { upstream, gw, route, actor, session, of };
};

describe.skipIf(process.env.E2E_APPROVAL_EXPIRATION !== "1")(
  "the times an approval runs on",
  () => {
    scenario(
      "a kept call nobody answered in 15 minutes expires, the same call is told so once, and nothing is sent",
      async (cx) => {
        const { upstream, gw, route, actor, session, of } = await start(cx);
        const keptAt = Date.now();
        const pending = expectPending(await send(route, CALL), of);
        const { approvalId } = pending;

        // Until two minutes before its end: each read is held open by the
        // door, and each finds it waiting.
        const lateEnough = pending.expiresAt.getTime() - 120_000;
        while (Date.now() < lateEnough) {
          const now = await outcomeOf(gw.origin, approvalId, session, 30);
          expect(now.state).toBe("waiting");
        }
        expect(await waitingFor(gw.origin, actor)).toHaveLength(1);

        // The same call, sent inside its last two minutes, is told at once
        // that it still waits, and its end did not move.
        const late = expectPending(await send(route, CALL), of);
        expect(late.approvalId).toBe(approvalId);
        expect(late.expiresAt.getTime()).toBe(pending.expiresAt.getTime());

        // Its time is over from the second its end passes, whether or not
        // the gateway's sweep has come by. The end is told in whole
        // seconds, so the first send after it is one second later.
        const over = pending.expiresAt.getTime() + 1_000;
        await new Promise((r) => setTimeout(r, over - Date.now()));
        expect(Date.now() - keptAt).toBeGreaterThanOrEqual(KEEP_MS - 2_000);

        // The first same call after its end is told, once, that nobody
        // answered. Nothing read the call between its end and this send.
        const res = await send(route, CALL);
        expect(await waitingFor(gw.origin, actor)).toEqual([]);
        expect(res.status, res.body).toBe(403);
        expect(res.json()).toMatchObject({
          error: "manual_approval_denied",
          reason: "expired",
          approval_id: approvalId,
          message: expect.stringContaining("expired without approval"),
        });
        expect(res.header("x-onecli-decision")).toBe("blocked");
        expect(res.header("x-should-retry")).toBe("false");

        expect((await outcomeOf(gw.origin, approvalId, session)).state).toBe(
          "expired",
        );
        expect(await waitingFor(gw.origin, actor)).toEqual([]);
        const stale = await decide(gw.origin, approvalId, actor, "approve");
        expect(stale.status).toBe(404);
        expect(upstream.requests()).toHaveLength(0);

        // Told once, the same call asks a person again.
        const fresh = expectPending(await send(route, CALL), of);
        expect(fresh.approvalId).not.toBe(approvalId);
        expect(upstream.requests()).toHaveLength(0);
      },
      KEEP_MS + 120_000,
    );

    scenario(
      "a call that waits on its connection expires after 180 seconds and is told what is true of it, and the same call then needs a fresh approval",
      async (cx) => {
        const { upstream, gw, route, actor } = await start(cx);
        // One byte over what is kept.
        const call: AgentCall = {
          method: "POST",
          path: "/v1/upload",
          headers: { "content-type": "text/plain" },
          body: "x".repeat(1024 * 1024 + 1),
        };
        // A call that could be kept, whose agent asked for it to wait.
        const askedToWait: AgentCall = {
          method: "POST",
          path: "/v1/notes",
          headers: {
            "content-type": "application/json",
            "x-onecli-keep": "false",
          },
          body: JSON.stringify({ note: "wait for me" }),
        };
        const heldRows = async () => {
          const rows = await waitingFor(gw.origin, actor);
          expect(rows).toHaveLength(1);
          expect(rows[0]?.kept).toBe(false);
          return rows[0]?.id ?? "";
        };

        const asked = Date.now();
        const waiting = await sendAndWait(route, call, 1_000);
        const original = await heldRows();
        const alsoWaiting = await sendAndWait(route, askedToWait, 1_000);
        const expired = await waiting.answer;
        // The cleanup counts in whole seconds. Allow that rounding, and
        // catch a shortened deadline.
        expect(Date.now() - asked).toBeGreaterThanOrEqual(
          CONNECTION_WAIT_MS - 1_000,
        );
        expect(expired.status, expired.body).toBe(403);
        expect(expired.header("x-should-retry")).toBe("false");
        // Its request is gone with its connection, so the answer carries
        // the page where a person answers the next send.
        expect(expired.json()).toMatchObject({
          error: "manual_approval_denied",
          reason: "expired",
          approval_id: original,
          message: expect.stringContaining("Nobody answered"),
          url: expect.stringContaining("/approve/"),
        });
        expect(upstream.requests()).toHaveLength(0);
        const stale = await decide(gw.origin, original, actor, "approve");
        expect(stale.status).toBe(404);

        // `onecli exec` would have stopped the first call at once, and it
        // is told so. It changes nothing for a call whose agent asked for
        // the wait, which is told that instead.
        expect(expired.json()).toMatchObject({
          message: expect.stringContaining(
            "Run with `onecli exec -- <command>`, such a call does not wait",
          ),
        });
        const askedExpired = await alsoWaiting.answer;
        expect(askedExpired.status, askedExpired.body).toBe(403);
        expect(askedExpired.json()).toMatchObject({
          error: "manual_approval_denied",
          reason: "expired",
          message: expect.stringContaining(
            "It was sent with `X-OneCLI-Keep: false`, so OneCLI did not keep it",
          ),
          url: expect.stringContaining("/approve/"),
        });
        expect(askedExpired.json()).toMatchObject({
          message: expect.not.stringContaining("Run with"),
        });
        expect(upstream.requests()).toHaveLength(0);

        const again = await sendAndWait(route, call, 1_000);
        const fresh = await heldRows();
        expect(fresh).not.toBe(original);
        expect(upstream.requests()).toHaveLength(0);
        await decide(gw.origin, fresh, actor, "approve");
        expect((await again.answer).status).toBe(200);
        const seen = await upstream.waitForRequests(1);
        expect(seen).toHaveLength(1);
        expect(seen[0]?.body).toBe(call.body);
      },
      CONNECTION_WAIT_MS + 60_000,
    );
  },
);
