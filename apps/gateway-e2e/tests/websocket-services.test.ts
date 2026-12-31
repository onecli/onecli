import { describe, expect, vi } from "vitest";

import { useApiServices } from "../src/api.js";
import { flushVaultCache } from "../src/control.js";
import type { WorldSpec } from "../src/fixtures.js";
import { allowSecret, savePermissions } from "../src/permissions.js";
import { scenario, type Cx } from "../src/scenario.js";
import { unlistFrom } from "../src/session.js";
import { openWebSocket } from "../src/websocket.js";

/**
 * An open WebSocket does not outlive the services it was let through with,
 * through the real binary.
 *
 * The handshake carried the service's credential, and frames are not
 * requests: nothing on the socket asks again. So when the socket's vault
 * is flushed, which the API does after each change to it, the gateway
 * decides the upgrade again as it would decide a new one. When a new one
 * would no longer be let through with the service the socket carries, it
 * writes a close frame (1008, `service_no_longer_allowed`) and closes both
 * ends: the service was taken out of the session, deleted, set to never or
 * to ask (a WebSocket cannot wait for an approval), or a rule now blocks
 * it. A change to another service keeps it open.
 *
 * The rows are changed by hand or by the API's own permission service, as
 * the API changes them, and the flush the API sends is sent by hand.
 * Hermetic: the upstream is a local stub.
 */

const PATH = "/ws/v1/stream";
/** Told: the bound promised. */
const BOUND_MS = 10_000;
const CLOSE = "service_no_longer_allowed";

/** The socket's key, for the stub's host, and a second key for another
 * host, both listed by the session. */
const TWO_KEYS: WorldSpec["secrets"] = [
  {
    hostPattern: "127.0.0.1",
    headerName: "x-test-key",
    value: "sk-e2e-ws-services",
  },
  {
    hostPattern: "other.e2e.invalid",
    headerName: "x-test-key",
    value: "sk-e2e-ws-services-other",
  },
];

const PERMITTED: WorldSpec = {
  withApiKey: true,
  permitAll: true,
  secrets: TWO_KEYS,
};

/**
 * An open socket of the scenario's session on `world`, proven to carry the
 * key and bytes. `beforeOpen` runs once the gateway is up.
 */
const openOne = async (
  cx: Cx,
  world: WorldSpec,
  beforeOpen?: (gw: { origin: string }) => Promise<void>,
) => {
  const upstream = await cx.upstreamWs();
  await cx.seed(world);
  const gw = await cx.startGateway();
  await beforeOpen?.(gw);
  const ws = await openWebSocket(gw.origin, {
    authority: upstream.authority,
    path: PATH,
    token: cx.ids.sessionToken,
    caPath: gw.caPath,
  });
  expect(ws.status).toBe(101);
  const [upgrade] = await upstream.waitForUpgrades(1);
  // The handshake carried the key: the socket uses the service.
  expect(upgrade?.header("x-test-key")).toBe("sk-e2e-ws-services");
  let sent = 0;
  /** One round trip. Rejects when the socket no longer carries bytes. */
  const exchange = async (): Promise<void> => {
    sent += 1;
    const ping = `PING-${String(sent)}\n`;
    ws.send(ping);
    await vi.waitFor(() =>
      expect(upstream.upgrades()[0]?.received()).toContain(ping),
    );
    upstream.sendToClient(`PONG-${String(sent)}\n`);
    expect(await ws.receive("\n")).toBe(`PONG-${String(sent)}\n`);
  };
  await exchange();
  return { upstream, gw, ws, exchange };
};

/** The close the gateway writes, as bytes: FIN and the close opcode, the
 * length, 1008, then the reason. */
const closeFrame = (reason: string): Buffer =>
  Buffer.concat([
    Buffer.from([0x88, 2 + reason.length, 1008 >> 8, 1008 & 0xff]),
    Buffer.from(reason, "latin1"),
  ]);

/** Both ends are closed within the bound, and the last thing the client
 * was sent, after its `replies` round trips, is the close frame, byte for
 * byte. */
const expectClosed = async (
  { ws, upstream, gw }: Awaited<ReturnType<typeof openOne>>,
  replies = 1,
): Promise<void> => {
  // What the socket carried before the close: the replies so far.
  const before = Array.from(
    { length: replies },
    (_, n) => `PONG-${String(n + 1)}\n`,
  ).join("");
  const all = await ws.ended(BOUND_MS);
  expect(all.subarray(0, before.length).toString("latin1")).toBe(before);
  expect(all.subarray(before.length).toString("hex")).toBe(
    closeFrame(CLOSE).toString("hex"),
  );
  await vi.waitFor(() => expect(upstream.upgrades()[0]?.ended()).toBe(true));
  await gw.waitForLog("WebSocket closed: its services are no longer allowed");
};

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

const keyOf = (cx: Cx, n: number) => `${cx.ids.vault}-sec-${String(n)}`;

describe("an open WebSocket and its services", () => {
  scenario(
    "stays open when another service is taken out of the session",
    async (cx) => {
      const { ws, gw, exchange } = await openOne(cx, PERMITTED);
      await unlistFrom(cx.db.prisma, cx.ids.org, cx.ids.session, [
        { secret: keyOf(cx, 1) },
      ]);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await wait(1_500);
      await exchange();
      ws.close();
    },
  );

  scenario("its service taken out of the session, it is closed", async (cx) => {
    const open = await openOne(cx, PERMITTED);
    await unlistFrom(cx.db.prisma, cx.ids.org, cx.ids.session, [
      { secret: keyOf(cx, 0) },
    ]);
    // As the API does after it changes a session's services.
    await flushVaultCache(open.gw.origin, cx.ids.apiKey);
    await expectClosed(open);
  });

  scenario("its service deleted, it is closed", async (cx) => {
    const open = await openOne(cx, PERMITTED);
    await cx.db.prisma.secret.delete({ where: { id: keyOf(cx, 0) } });
    await flushVaultCache(open.gw.origin, cx.ids.apiKey);
    await expectClosed(open);
  });

  scenario(
    "its service set to never by the permission service, it is closed",
    async (cx) => {
      const open = await openOne(
        cx,
        { withApiKey: true, secrets: TWO_KEYS },
        async (gw) => {
          await useApiServices(cx, gw.origin);
          await allowSecret(cx, cx.ids.vault, keyOf(cx, 0));
          await flushVaultCache(gw.origin, cx.ids.apiKey);
        },
      );
      await savePermissions(
        cx,
        cx.ids.vault,
        { table: "secret", id: keyOf(cx, 0) },
        { service: "never", tools: [] },
      );
      await flushVaultCache(open.gw.origin, cx.ids.apiKey);
      await expectClosed(open);
    },
  );

  scenario(
    "its service set to ask by the permission service, it is closed",
    async (cx) => {
      const open = await openOne(
        cx,
        { withApiKey: true, secrets: TWO_KEYS },
        async (gw) => {
          await useApiServices(cx, gw.origin);
          await allowSecret(cx, cx.ids.vault, keyOf(cx, 0));
          await flushVaultCache(gw.origin, cx.ids.apiKey);
        },
      );
      // A WebSocket cannot wait for an approval: a new upgrade is refused.
      await savePermissions(
        cx,
        cx.ids.vault,
        { table: "secret", id: keyOf(cx, 0) },
        { service: "ask", tools: [] },
      );
      await flushVaultCache(open.gw.origin, cx.ids.apiKey);
      await expectClosed(open);
    },
  );

  scenario("a rule that now blocks its host, it is closed", async (cx) => {
    const open = await openOne(cx, {
      ...PERMITTED,
      rules: [
        {
          name: "block-the-stub",
          action: "block",
          enabled: false,
          targets: [{ hostPattern: "127.0.0.1" }],
        },
      ],
    });
    await cx.db.prisma.policyRuleV2.update({
      where: { id: `${cx.ids.vault}-rule-0` },
      data: { enabled: true },
    });
    await flushVaultCache(open.gw.origin, cx.ids.apiKey);
    await expectClosed(open);
  });

  scenario(
    "a change nobody is told of yet leaves it open until the flush",
    async (cx) => {
      const open = await openOne(cx, PERMITTED);
      await unlistFrom(cx.db.prisma, cx.ids.org, cx.ids.session, [
        { secret: keyOf(cx, 0) },
      ]);
      // Not told: a new upgrade would still be decided from the cache now.
      await wait(1_500);
      await open.exchange();
      await flushVaultCache(open.gw.origin, cx.ids.apiKey);
      await expectClosed(open, 2);
    },
  );
});
