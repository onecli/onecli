import { describe, expect } from "vitest";

import { waitForConnectionRefused } from "../src/gateway.js";
import { startHeldRequest } from "../src/proxy.js";
import { scenario } from "../src/scenario.js";
import { openWebSocket } from "../src/websocket.js";

/**
 * What the gateway does when it is asked to stop.
 *
 * Until this existed the binary had no signal handler at all — and because it
 * runs as PID 1 in its container, the kernel discarded SIGTERM outright, so
 * every deploy waited out the orchestrator's stop timeout and ended in a
 * SIGKILL that cut live requests mid-flight.
 *
 * These tests drive the real signal and assert on what an operator and an agent
 * can actually observe: the exit, its timing, and what happened to the work
 * that was in progress.
 */
describe("graceful shutdown", () => {
  scenario("exits promptly and cleanly when idle", async (cx) => {
    const gw = await cx.startGateway();

    // Leaves an idle keep-alive connection parked behind undici's global
    // agent — so the drain has something real to close. Without it this test
    // would pass against a gateway that only ever handles the trivial case.
    expect((await fetch(`${gw.origin}/healthz`)).status).toBe(200);

    const exit = await gw.terminate();

    // `code 0, signal null` is unproducible without a handler: an unhandled
    // SIGTERM reports `code null, signal "SIGTERM"`.
    expect(exit.code).toBe(0);
    expect(exit.signal).toBeNull();
    expect(exit.durationMs).toBeLessThan(4_000);

    // The log contract the suite depends on, pinned here and nowhere else.
    await gw.waitForLog("shutdown started", 1_000);
    await gw.waitForLog("drain complete", 1_000);
  });

  scenario("finishes an in-flight request but refuses new ones", async (cx) => {
    const upstream = await cx.upstream();
    // Held well inside the drain deadline: past it the gateway is entitled to
    // cut this request, and the test would be asserting the wrong thing.
    upstream.respond({ status: 200, body: '{"done":true}', delayMs: 2_500 });
    await cx.seed();
    const gw = await cx.startGateway();

    const held = await startHeldRequest(
      gw.origin,
      { url: upstream.url("/v1/slow"), token: cx.ids.sessionToken },
      100,
    );
    // The forward leg has reached the upstream and no response byte has been
    // written back — the request is genuinely in flight when the signal lands.
    await upstream.waitForRequests(1);

    const exit = gw.terminate();

    // Refusal must arrive strictly before the upstream would have answered.
    // That overlap is the proof: the listener closed while this process was
    // still on the hook for a response it had not yet sent.
    await waitForConnectionRefused(gw.origin, 2_000);

    const res = await held.response;
    expect(res.status).toBe(200);
    expect(res.body).toBe('{"done":true}');
    expect((await exit).code).toBe(0);
  });

  scenario("cuts a stuck request at the drain deadline", async (cx) => {
    const upstream = await cx.upstream();
    // Never answers. The gateway tracks this connection, so without a deadline
    // the drain would wait on it forever.
    upstream.respond({ status: 200, body: "{}", delayMs: 60_000 });
    await cx.seed();
    // The knob is the WHOLE shutdown budget; the drain gets what is left after
    // the reserve held back for the flush and the pool close. 5 total leaves
    // the drain ~1s, well clear of the 9s default.
    const gw = await cx.startGateway({
      env: { GATEWAY_SHUTDOWN_TIMEOUT_SECS: "5" },
    });

    const held = await startHeldRequest(
      gw.origin,
      { url: upstream.url("/v1/never"), token: cx.ids.sessionToken },
      100,
    );
    await upstream.waitForRequests(1);

    const exit = await gw.terminate();

    // Lower bound: the deadline is a grace period, not an instant cut — the
    // request was given its second before being abandoned. Upper bound: the
    // env override was honored, so a hardcoded 5s default lands outside.
    expect(exit.durationMs).toBeGreaterThan(700);
    expect(exit.durationMs).toBeLessThan(4_000);
    expect(exit.code).toBe(0);

    await expect(held.response).rejects.toThrow();
  });

  scenario("an open WebSocket does not delay shutdown", async (cx) => {
    const upstream = await cx.upstreamWs();
    await cx.seed();
    const gw = await cx.startGateway();

    const ws = await openWebSocket(gw.origin, {
      authority: upstream.authority,
      path: "/ws/v1/stream",
      token: cx.ids.sessionToken,
      caPath: gw.caPath,
    });
    expect(ws.status).toBe(101);

    // Carry a byte before signalling. A 101 only proves the pipe was built;
    // one that had since died would still let the gateway exit fast, and the
    // timing assertion below would then pass for the wrong reason.
    await upstream.waitForUpgrades(1);
    upstream.sendToClient("LIVE\n");
    expect(await ws.receive("\n")).toBe("LIVE\n");

    const exit = await gw.terminate();
    ws.close();

    // A WebSocket is a pipe, not a request: it has no completion to wait for,
    // so the drain deliberately does not track it. The in-flight-request test
    // above is the other half — that one the drain DOES wait for, and the
    // contrast is the point.
    expect(exit.code).toBe(0);
    expect(exit.durationMs).toBeLessThan(4_000);
  });

  scenario("drains the same way on SIGINT", async (cx) => {
    const gw = await cx.startGateway();

    // SIGTERM and SIGINT are separate registrations; handling only one is a
    // one-line omission that would leave Ctrl-C killing the process outright.
    const exit = await gw.terminate({ signal: "SIGINT" });

    expect(exit.code).toBe(0);
    expect(exit.signal).toBeNull();
  });
});

describe("shutdown with work held for approval", () => {
  scenario(
    "answers a waiting approval poll instead of cutting it",
    async (cx) => {
      await cx.seed({ withApiKey: true });
      const gw = await cx.startGateway();

      // Nothing is pending, so the gateway holds this open for its full 30s
      // window — long enough to pin the entire drain if shutdown ignored it.
      const poll = fetch(`${gw.origin}/v1/approvals/pending`, {
        headers: { authorization: `Bearer ${cx.ids.apiKey}` },
      });
      await new Promise((r) => setTimeout(r, 300));

      const exit = await gw.terminate();

      // A real response, not a severed connection: the poller learns there is
      // nothing to review and re-polls against the replacement instance.
      const res = await poll;
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ requests: [] });
      expect(exit.code).toBe(0);
      expect(exit.durationMs).toBeLessThan(4_000);
    },
  );
});
