import { readFileSync } from "node:fs";

import { ProxyAgent, request } from "undici";
import { describe, expect } from "vitest";

import {
  decideApproval,
  flushVaultCache,
  pendingApprovalsNow,
  waitForApproval,
} from "../src/control.js";
import {
  UNKEEPABLE_BODY,
  connectThroughProxy,
  proxyAuthHeader,
  startHeldRequest,
} from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { endSession, unlistFrom } from "../src/session.js";

/**
 * What a session that is over can no longer do with what it already has
 * waiting or open, through the real binary.
 *
 * The calls here wait on their own connection: they carry a body too large
 * to be kept. What becomes of a kept call whose session is over, or lost
 * its service, is in `kept-calls.test.ts`.
 *
 * - A call held for approval does not outlive its session. An approval says
 *   "this call may run", not "this session may still make it": at release
 *   the gateway asks again, from the database, whether the session is live,
 *   still lists the service the call carries, and is still let out by the
 *   vault's permissions. If not, nothing is sent.
 * - A held call whose session is over is let go within seconds, with the
 *   answer a session that is over gets, instead of hanging until the client
 *   gives up.
 * - A request on a connection that was accepted while the session was live
 *   is told the session is over (401 `session_over`, the same decision
 *   header as a new connection's 407) and the connection is closed, so the
 *   next attempt meets that 407. Not a 502, which an agent retries for ever.
 *
 * The rows are changed by hand, as the API changes them. Hermetic: the
 * upstream is a local stub.
 */

const SECRET = "sk-e2e-held-call-value";
/** How long to prove the socket is held before acting on it. */
const HOLD_MS = 300;

const WORLD = {
  withApiKey: true,
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
  rules: [
    {
      name: "needs-approval",
      action: "allow" as const,
      requireApproval: true,
      targets: [{ hostPattern: "127.0.0.1" }],
    },
  ],
};

/** Seed, start the gateway, and hold one call of the scenario's session. */
const holdOne = async (cx: Cx) => {
  const upstream = await cx.upstream();
  upstream.respond({ status: 200, body: "{}" });
  await cx.seed(WORLD);
  const gw = await cx.startGateway();
  const held = await startHeldRequest(
    gw.origin,
    {
      method: "POST",
      url: upstream.url("/v1/send"),
      token: cx.ids.sessionToken,
      // Too large to be kept, so it waits on its connection.
      body: UNKEEPABLE_BODY,
    },
    HOLD_MS,
  );
  const approval = await waitForApproval(gw, cx.ids.apiKey);
  return { upstream, gw, held, approval };
};

describe("a held call and its session", () => {
  scenario(
    "an approved call goes out with the key while its session is live",
    async (cx) => {
      // The control for the scenes below: the same world, nothing taken away.
      const { upstream, gw, held, approval } = await holdOne(cx);

      await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");

      expect((await held.response).status).toBe(200);
      const [sent] = await upstream.waitForRequests(1);
      expect(sent?.header("x-test-key")).toBe(SECRET);
    },
  );

  scenario(
    "a session ended while its call is held: an approval sends nothing",
    async (cx) => {
      const { upstream, gw, held, approval } = await holdOne(cx);

      await endSession(cx.db.prisma, cx.ids.session);
      // At once, before the gateway's own watch has let the call go.
      await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");

      const res = await held.response;
      expect(res.status).toBe(401);
      expect(res.json()).toMatchObject({ error: "session_over" });
      expect(res.header("x-onecli-decision")).toBe("unauthenticated");
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a session ended while its call is held: the call is let go, nobody deciding",
    async (cx) => {
      const { upstream, gw, held, approval } = await holdOne(cx);

      await endSession(cx.db.prisma, cx.ids.session);

      // Seconds, not the client's own patience or the approval's 3 minutes.
      const started = Date.now();
      const res = await held.response;
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(res.status).toBe(401);
      expect(res.json()).toMatchObject({ error: "session_over" });
      expect(upstream.requests()).toHaveLength(0);
      // And its card is gone, taken when the call was let go: nobody is
      // asked to approve it. Read before anyone decides, since a decision
      // takes the card too.
      expect(await pendingApprovalsNow(gw, cx.ids.apiKey)).toEqual([]);
      const late = await decideApproval(
        gw,
        cx.ids.apiKey,
        approval.id,
        "approve",
      );
      expect(late.status).toBe(404);
      expect(late.body).toMatchObject({ error: "approval_not_found" });
    },
  );

  scenario(
    "a session that ran out while its call is held: an approval sends nothing",
    async (cx) => {
      const { upstream, gw, held, approval } = await holdOne(cx);

      await cx.db.prisma.agentSession.update({
        where: { id: cx.ids.session },
        data: { expiresAt: new Date(Date.now() - 1_000) },
      });
      await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");

      const res = await held.response;
      expect(res.status).toBe(401);
      expect(res.json()).toMatchObject({ error: "session_over" });
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a service taken out of the session while its call is held: an approval sends nothing",
    async (cx) => {
      const { upstream, gw, held, approval } = await holdOne(cx);

      await unlistFrom(cx.db.prisma, cx.ids.org, cx.ids.session, [
        { secret: `${cx.ids.vault}-sec-0` },
      ]);
      await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");

      const res = await held.response;
      expect(res.status).toBe(403);
      expect(res.json()).toMatchObject({ error: "approval_no_longer_valid" });
      expect(res.header("x-onecli-decision")).toBe("blocked");
      // Not sent without the key either: nothing left the gateway.
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "the vault's permission for the key taken away while its call is held: an approval sends nothing",
    async (cx) => {
      const { upstream, gw, held, approval } = await holdOne(cx);

      // The row `permitAll` wrote for the key: the vault no longer lets its
      // sessions use it. The session still lists it.
      await cx.db.prisma.policyRuleV2.delete({
        where: { id: `${cx.ids.vault}-permit-s0` },
      });
      await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");

      const res = await held.response;
      expect(res.status).toBe(403);
      expect(res.json()).toMatchObject({ error: "approval_no_longer_valid" });
      expect(res.header("x-onecli-decision")).toBe("blocked");
      expect(upstream.requests()).toHaveLength(0);
    },
  );
});

describe("a kept connection and its session", () => {
  scenario(
    "a request on a connection opened before the session ended is told the session is over",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      upstream.respond({ status: 200, body: "{}" });
      await cx.seed({ ...WORLD, rules: [] });
      const gw = await cx.startGateway();
      // One client, one tunnel, kept open between requests.
      const agent = new ProxyAgent({
        uri: gw.origin,
        token: proxyAuthHeader(cx.ids.sessionToken),
        requestTls: { ca: readFileSync(gw.caPath, "utf8") },
      });
      const call = async () => {
        const res = await request(`https://${upstream.authority}/v1/models`, {
          dispatcher: agent,
        });
        return {
          status: res.statusCode,
          headers: res.headers,
          body: await res.body.text(),
        };
      };
      try {
        expect((await call()).status).toBe(200);

        await endSession(cx.db.prisma, cx.ids.session);
        // As the API does when it ends a session.
        await flushVaultCache(gw.origin, cx.ids.apiKey);

        const after = await call();
        expect(after.status).toBe(401);
        expect(JSON.parse(after.body)).toMatchObject({
          error: "session_over",
        });
        expect(after.headers["x-onecli-decision"]).toBe("unauthenticated");
        expect(after.headers.connection).toBe("close");
        // The connection was closed, so the next attempt is a new CONNECT,
        // and that meets the 407.
        expect(
          (
            await connectThroughProxy(gw.origin, upstream.authority, {
              token: cx.ids.sessionToken,
            })
          ).status,
        ).toBe(407);
        expect(upstream.requests()).toHaveLength(1);
        expect(gw.logs()).not.toContain("rule resolution failed mid-session");
      } finally {
        await agent.close();
      }
    },
  );
});
