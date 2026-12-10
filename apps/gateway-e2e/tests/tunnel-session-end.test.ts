import { describe, expect, vi } from "vitest";

import { flushVaultCache } from "../src/control.js";
import { scenario, type Cx } from "../src/scenario.js";
import { endSession } from "../src/session.js";
import { connectTunnel, readHttpResponse } from "../src/tunnel.js";

/**
 * An open tunnel (`CONNECT` with proxy username `open`) does not outlive its
 * session, through the real binary.
 *
 * The tunnel carries no credential, but it is the session's way out, and
 * the bytes inside are the client's own TLS: nothing in it is a request the
 * gateway could ask about again. So the gateway watches the session for as
 * long as the tunnel is open, and closes both ends when it is over or
 * paused. It writes nothing into the pipe: it cannot speak inside the
 * client's TLS.
 *
 * The watch is the one an open WebSocket has
 * (`websocket-session-end.test.ts`, which also holds what a failed read
 * does): told by a flush of the vault, closed within 10 seconds. Run out,
 * at the end date. Not told, within 70 seconds.
 *
 * The rows are changed by hand, as the API changes them. Where a scene
 * says "told", the flush the API sends is sent by hand. Hermetic: the
 * upstream is a local stub.
 */

/** Told, or at its end date: the bound promised. */
const BOUND_MS = 10_000;
/** Not told: the gateway reads once a minute. The bound promised. */
const NOT_TOLD_BOUND_MS = 70_000;
/** How far ahead a scene about the end date puts it. */
const ENDS_IN_MS = 4_000;

/** An open tunnel of the scenario's session to a TLS stub. */
const openOne = async (cx: Cx, endsInMs?: number) => {
  const upstream = await cx.upstreamTls();
  upstream.respond({ status: 200, body: '{"origin":"saw me"}' });
  await cx.seed({ withApiKey: true });
  // Before the tunnel opens, so the session it opens on has this end date.
  const endsAt =
    endsInMs === undefined ? undefined : new Date(Date.now() + endsInMs);
  if (endsAt !== undefined) {
    await cx.db.prisma.agentSession.update({
      where: { id: cx.ids.session },
      data: { expiresAt: endsAt },
    });
  }
  const gw = await cx.startGateway();
  const result = await connectTunnel(gw.origin, {
    authority: upstream.authority,
    token: cx.ids.sessionToken,
    user: "open",
  });
  if (result.kind !== "open") {
    throw new Error(`the CONNECT did not open: ${result.reply.body}`);
  }
  const { tunnel } = result;
  // The gateway's own connection to the upstream, which it must close too.
  await vi.waitFor(() => expect(upstream.openConnections()).toBe(1));
  /** When the gateway closed the tunnel, in ms from now. */
  const closed = new Promise<number>((done) => {
    const started = Date.now();
    tunnel.socket.once("close", () => done(Date.now() - started));
  });
  /** One HTTPS request inside the tunnel, against the stub's own cert. */
  const requestInside = async () => {
    if (upstream.cert === undefined) throw new Error("no TLS stub");
    const tls = await tunnel.tls({
      ca: upstream.cert,
      servername: "127.0.0.1",
    });
    tls.write(
      `GET /inside HTTP/1.1\r\nHost: ${upstream.authority}\r\nConnection: close\r\n\r\n`,
    );
    return readHttpResponse(tls);
  };
  return { gw, upstream, tunnel, closed, requestInside, endsAt };
};

/** Both ends of the tunnel are closed by the gateway within the bound. */
const expectClosed = async (
  { tunnel, closed, upstream }: Awaited<ReturnType<typeof openOne>>,
  boundMs = BOUND_MS,
): Promise<void> => {
  const took = await Promise.race([
    closed,
    new Promise<number>((_, fail) =>
      setTimeout(
        () => fail(new Error("the tunnel was still open at the bound")),
        boundMs,
      ),
    ),
  ]);
  expect(took).toBeLessThan(boundMs);
  // The upstream's end too.
  await vi.waitFor(() => expect(upstream.openConnections()).toBe(0));
  tunnel.close();
};

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

describe("an open tunnel and its session", () => {
  scenario("stays open while its session lives", async (cx) => {
    const { gw, tunnel, requestInside } = await openOne(cx);
    try {
      // A flush with nothing changed reads the session and closes nothing.
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await wait(1_500);
      expect(tunnel.socket.destroyed).toBe(false);
      expect((await requestInside()).status).toBe(200);
    } finally {
      tunnel.close();
    }
  });

  scenario("told its session was ended, it is closed", async (cx) => {
    const open = await openOne(cx);
    const { gw } = open;
    await endSession(cx.db.prisma, cx.ids.session);
    // As the API does when it ends a session.
    await flushVaultCache(gw.origin, cx.ids.apiKey);
    await expectClosed(open);
    await gw.waitForLog("tunnel closed: its session stopped");
  });

  scenario(
    "told its starter can no longer use the vault, it is closed",
    async (cx) => {
      const open = await openOne(cx);
      const { gw } = open;
      await cx.db.prisma.organizationMember.update({
        where: {
          organizationId_userId: {
            organizationId: cx.ids.org,
            userId: cx.ids.starter,
          },
        },
        data: { status: "suspended" },
      });
      // As the API does when it suspends a member.
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectClosed(open);
    },
  );

  scenario(
    "is closed at its session's end date, with nobody telling",
    async (cx) => {
      const open = await openOne(cx, ENDS_IN_MS);
      const { endsAt } = open;
      await expectClosed(open);
      // At the date: not before it, and not at the next minute's read.
      const late = Date.now() - (endsAt?.getTime() ?? 0);
      expect(late).toBeGreaterThanOrEqual(0);
      expect(late).toBeLessThan(3_000);
    },
  );

  scenario(
    "given more time and not told, it is not closed at its old date",
    async (cx) => {
      const { tunnel, requestInside } = await openOne(cx, ENDS_IN_MS);
      try {
        await cx.db.prisma.agentSession.update({
          where: { id: cx.ids.session },
          data: { expiresAt: new Date(Date.now() + 3_600_000) },
        });
        await wait(ENDS_IN_MS + 3_000);
        expect(tunnel.socket.destroyed).toBe(false);
        expect((await requestInside()).status).toBe(200);
      } finally {
        tunnel.close();
      }
    },
  );

  scenario(
    "ended with nobody telling, it is closed within 70 seconds",
    async (cx) => {
      const open = await openOne(cx);
      await endSession(cx.db.prisma, cx.ids.session);
      await expectClosed(open, NOT_TOLD_BOUND_MS);
    },
    NOT_TOLD_BOUND_MS + 30_000,
  );
});
