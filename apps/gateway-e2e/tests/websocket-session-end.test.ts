import { describe, expect, vi } from "vitest";

import { takeDatabaseOffline } from "../src/db-offline.js";
import { scenario, type Cx } from "../src/scenario.js";
import { flushVaultCache } from "../src/control.js";
import { endSession } from "../src/session.js";
import { openWebSocket } from "../src/websocket.js";

/**
 * An open WebSocket does not outlive its session, through the real binary.
 *
 * The handshake carried the session's credential, and frames are not
 * requests: nothing on the socket asks again. So the gateway watches the
 * session for as long as the socket is open, and when it is over or paused
 * it writes a close frame (1008, with the code as its reason) and closes
 * both ends. A socket can stay open for hours, so the watch reads the
 * session when there is a reason to, not on a short tick:
 *
 * - told: the session's vault is flushed, which the API does after it ends
 *   a session or changes who may use the vault. Closed within 10 seconds.
 * - run out: at the session's end date, by a timer, with nobody telling. A
 *   session given more time is not closed at its old date.
 * - not told: once a minute. Closed within 70 seconds.
 * - a read the database cannot answer closes nothing, except at the end
 *   date, where the last thing known is that the session ends.
 *
 * The rows are changed by hand, as the API changes them. Where a scene
 * says "told", the flush the API sends is sent by hand. Hermetic: the
 * upstream is a local stub.
 */

const SECRET = "sk-e2e-ws-session-end";
const PATH = "/ws/v1/stream";
/** Told, or at its end date: the bound promised. */
const BOUND_MS = 10_000;
/** Not told: the gateway reads once a minute. The bound promised. */
const NOT_TOLD_BOUND_MS = 70_000;
/** How far ahead a scene about the end date puts it. */
const ENDS_IN_MS = 4_000;

const WORLD = {
  withApiKey: true,
  permitAll: true,
  secrets: [
    { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
  ],
};

/** An open socket of the scenario's session, proven to carry bytes. */
const openOne = async (cx: Cx, endsInMs?: number) => {
  const upstream = await cx.upstreamWs();
  await cx.seed(WORLD);
  // Before the socket opens, so the session it opens on has this end date.
  const endsAt =
    endsInMs === undefined ? undefined : new Date(Date.now() + endsInMs);
  if (endsAt !== undefined) {
    await cx.db.prisma.agentSession.update({
      where: { id: cx.ids.session },
      data: { expiresAt: endsAt },
    });
  }
  const gw = await cx.startGateway();
  const ws = await openWebSocket(gw.origin, {
    authority: upstream.authority,
    path: PATH,
    token: cx.ids.sessionToken,
    caPath: gw.caPath,
  });
  expect(ws.status).toBe(101);
  await upstream.waitForUpgrades(1);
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
  return { upstream, gw, ws, exchange, endsAt };
};

/** The close the gateway writes, as bytes: FIN and the close opcode, the
 * length, 1008, then the code. */
const closeFrame = (code: string): Buffer =>
  Buffer.concat([
    Buffer.from([0x88, 2 + code.length, 1008 >> 8, 1008 & 0xff]),
    Buffer.from(code, "latin1"),
  ]);

/** Both ends are closed within the bound, and the last thing the client
 * was sent is the close frame with `code`, byte for byte. */
const expectClosedWith = async (
  { ws, upstream }: Awaited<ReturnType<typeof openOne>>,
  code: string,
  boundMs = BOUND_MS,
): Promise<void> => {
  // What the socket carried before the close: the one reply of `openOne`.
  const before = Buffer.byteLength("PONG-1\n");
  const all = await ws.ended(boundMs);
  // Compared as bytes: the frame type and the close code are not text.
  expect(all.subarray(before).toString("hex")).toBe(
    closeFrame(code).toString("hex"),
  );
  // The upstream's end too.
  await vi.waitFor(() => expect(upstream.upgrades()[0]?.ended()).toBe(true));
};

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

const suspendStarter = (cx: Cx) =>
  cx.db.prisma.organizationMember.update({
    where: {
      organizationId_userId: {
        organizationId: cx.ids.org,
        userId: cx.ids.starter,
      },
    },
    data: { status: "suspended" },
  });

describe("an open WebSocket and its session", () => {
  scenario("stays open while its session lives", async (cx) => {
    const { ws, gw, exchange } = await openOne(cx);
    // A flush with nothing changed reads the session and closes nothing.
    await flushVaultCache(gw.origin, cx.ids.apiKey);
    await wait(1_500);
    await exchange();
    ws.close();
  });

  scenario("told its session was ended, it is closed", async (cx) => {
    const open = await openOne(cx);
    await endSession(cx.db.prisma, cx.ids.session);
    // As the API does when it ends a session.
    await flushVaultCache(open.gw.origin, cx.ids.apiKey);
    await expectClosedWith(open, "session_over");
    await open.gw.waitForLog("WebSocket closed: its session stopped");
  });

  scenario(
    "told its starter can no longer use the vault, it is closed and told paused",
    async (cx) => {
      const open = await openOne(cx);
      await suspendStarter(cx);
      // As the API does when it suspends a member.
      await flushVaultCache(open.gw.origin, cx.ids.apiKey);
      await expectClosedWith(open, "session_paused");
    },
  );

  scenario(
    "is closed at its session's end date, with nobody telling",
    async (cx) => {
      const open = await openOne(cx, ENDS_IN_MS);
      await expectClosedWith(open, "session_over");
      // At the date: not before it, and not at the next minute's read.
      const late = Date.now() - (open.endsAt?.getTime() ?? 0);
      expect(late).toBeGreaterThanOrEqual(0);
      expect(late).toBeLessThan(3_000);
    },
  );

  scenario(
    "given more time and not told, it is not closed at its old date",
    async (cx) => {
      const { ws, exchange } = await openOne(cx, ENDS_IN_MS);
      // No flush: the gateway learns of the new date when it reads at the
      // old one.
      await cx.db.prisma.agentSession.update({
        where: { id: cx.ids.session },
        data: { expiresAt: new Date(Date.now() + 3_600_000) },
      });
      await wait(ENDS_IN_MS + 3_000);
      await exchange();
      ws.close();
    },
  );

  scenario(
    "ended with nobody telling, it is closed within 70 seconds",
    async (cx) => {
      const open = await openOne(cx);
      await endSession(cx.db.prisma, cx.ids.session);
      await expectClosedWith(open, "session_over", NOT_TOLD_BOUND_MS);
    },
    NOT_TOLD_BOUND_MS + 30_000,
  );

  scenario(
    "stays open when the database cannot be asked at the minute's read",
    async (cx) => {
      const { ws, gw, exchange } = await openOne(cx);
      await takeDatabaseOffline(cx);
      // Past the minute's read, which could not ask.
      await gw.waitForLog(
        "an open connection's session could not be read",
        NOT_TOLD_BOUND_MS,
      );
      await wait(1_000);
      await exchange();
      ws.close();
    },
    NOT_TOLD_BOUND_MS + 30_000,
  );

  scenario(
    "is closed at its end date when the database cannot be asked then",
    async (cx) => {
      const open = await openOne(cx, ENDS_IN_MS);
      await takeDatabaseOffline(cx);
      // The read at the end date could not ask.
      await open.gw.waitForLog(
        "an open connection's session could not be read",
        ENDS_IN_MS + BOUND_MS,
      );
      // Over, not paused: the date it knew has come, and nothing says
      // otherwise.
      await expectClosedWith(open, "session_over");
    },
  );
});
