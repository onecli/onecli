import { describe, expect } from "vitest";

import {
  decideApproval,
  flushVaultCache,
  waitForApproval,
} from "../src/control.js";
import { callOnTunnel, openTunnel } from "../src/mitm.js";
import {
  UNKEEPABLE_BODY,
  connectThroughProxy,
  startHeldRequest,
  throughProxy,
} from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";

/**
 * A paused session, through the real binary: the person who started it
 * cannot use its vault now (here: suspended in the organization). Nobody
 * ended it, and it works again when the person can.
 *
 * What it already has waiting or open is told `session_paused`, never
 * `session_over`: an agent told "over" stops for good, and this session
 * comes back.
 *
 * - A call that waits on its connection for approval (here: one too large
 *   to be kept) is let go with 401 `session_paused`, and an approval that
 *   comes first sends nothing and answers the same.
 * - A request on a connection opened while the session worked is answered
 *   401 `session_paused` and the connection is closed.
 * - A new connection gets the 407 every refused token gets, which never
 *   says paused.
 * - When the person can use the vault again, the same token works.
 *
 * The member row is changed by hand, as the API changes it, and the flush
 * the API sends after such a write is sent by hand. Hermetic: the upstream
 * is a local stub.
 */

const SECRET = "sk-e2e-paused-value";
/** How long to prove the socket is held before acting on it. */
const HOLD_MS = 300;

const PAUSED = {
  error: "session_paused",
  message:
    "This agent session is paused: what started it cannot use its vault now. Nothing was sent. It works again when it can. Tell your person.",
};

const WORLD = {
  withApiKey: true,
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
};

const ASKS = {
  ...WORLD,
  rules: [
    {
      name: "needs-approval",
      action: "allow" as const,
      requireApproval: true,
      targets: [{ hostPattern: "127.0.0.1" }],
    },
  ],
};

/** Suspend the session's starter, or bring them back. */
const setStarter = (cx: Cx, status: "active" | "suspended") =>
  cx.db.prisma.organizationMember.update({
    where: {
      organizationId_userId: {
        organizationId: cx.ids.org,
        userId: cx.ids.starter,
      },
    },
    data: { status },
  });

/** Seed, start the gateway, and hold one call of the scenario's session. */
const holdOne = async (cx: Cx) => {
  const upstream = await cx.upstream();
  upstream.respond({ status: 200, body: "{}" });
  await cx.seed(ASKS);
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

describe("a paused session", () => {
  scenario(
    "paused while its call is held: an approval sends nothing and says paused",
    async (cx) => {
      const { upstream, gw, held, approval } = await holdOne(cx);

      await setStarter(cx, "suspended");
      // At once, before the gateway's own watch has let the call go.
      await decideApproval(gw, cx.ids.apiKey, approval.id, "approve");

      const res = await held.response;
      expect(res.status).toBe(401);
      expect(res.json()).toEqual(PAUSED);
      expect(res.header("x-onecli-decision")).toBe("unauthenticated");
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "paused while its call is held: the call is let go, nobody deciding, and says paused",
    async (cx) => {
      const { upstream, held } = await holdOne(cx);

      await setStarter(cx, "suspended");

      const started = Date.now();
      const res = await held.response;
      expect(Date.now() - started).toBeLessThan(15_000);
      expect(res.status).toBe(401);
      expect(res.json()).toEqual(PAUSED);
      expect(upstream.requests()).toHaveLength(0);
    },
  );

  scenario(
    "a request on a connection opened before the pause is told paused, and the token works again when the person is back",
    async (cx) => {
      const upstream = await cx.upstreamTls();
      upstream.respond({ status: 200, body: "{}" });
      await cx.seed(WORLD);
      const gw = await cx.startGateway();
      // One client, one tunnel, kept open between requests.
      const first = openTunnel(gw, cx.ids.sessionToken);
      const second = openTunnel(gw, cx.ids.sessionToken);
      const callOn = (tunnel: typeof first) =>
        callOnTunnel(tunnel, upstream.authority);
      try {
        expect((await callOn(first)).status).toBe(200);

        await setStarter(cx, "suspended");
        await flushVaultCache(gw.origin, cx.ids.apiKey);

        const after = await callOn(first);
        expect(after.status).toBe(401);
        expect(JSON.parse(after.body)).toEqual(PAUSED);
        expect(after.headers["x-onecli-decision"]).toBe("unauthenticated");
        expect(after.headers.connection).toBe("close");
        // A new connection: the 407 of every refused token.
        expect(
          (
            await connectThroughProxy(gw.origin, upstream.authority, {
              token: cx.ids.sessionToken,
            })
          ).status,
        ).toBe(407);
        const plain = await cx.upstream();
        const refused = await throughProxy(gw.origin, {
          url: plain.url("/v1/models"),
          token: cx.ids.sessionToken,
        });
        expect(refused.status).toBe(407);
        expect(refused.json()).toMatchObject({ error: "unauthenticated" });
        expect(refused.body).not.toContain("session_paused");
        expect(upstream.requests()).toHaveLength(1);

        // The person is back: the same token, a new connection, the key.
        await setStarter(cx, "active");
        await flushVaultCache(gw.origin, cx.ids.apiKey);
        expect((await callOn(second)).status).toBe(200);
        const sent = await upstream.waitForRequests(2);
        expect(sent[1]?.header("x-test-key")).toBe(SECRET);
      } finally {
        await first.close();
        await second.close();
      }
    },
  );
});
