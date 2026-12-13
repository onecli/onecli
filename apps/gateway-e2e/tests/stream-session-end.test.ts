import { readFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { ProxyAgent, request } from "undici";
import { describe, expect } from "vitest";

import { flushVaultCache } from "../src/control.js";
import { proxyAuthHeader } from "../src/proxy.js";
import { scenario, type Cx } from "../src/scenario.js";
import { endSession, PEPPER } from "../src/session.js";
import type { StubUpstream } from "../src/upstream.js";

/**
 * A response that is still streaming does not outlive its session, through
 * the real binary, on each of the three ways in: the plain proxy door (an
 * absolute-form request with `Proxy-Authorization`), a `CONNECT` the
 * gateway opens, and the address form (`/r/<host>/...` with a bearer).
 *
 * The request was allowed when it arrived. Its answer can stream for hours
 * (a model's stream, a watch endpoint), so the gateway watches the session
 * while the body flows, on the watch an open WebSocket has
 * (`websocket-session-end.test.ts`): told by a flush of the vault, cut
 * within 10 seconds. Not told, within 70. Run out, at the end date, or
 * when the stream is one second old if that is later.
 *
 * Cut means a BROKEN transfer: the client's read fails. It never sees a
 * clean end, which would make a short answer look whole.
 *
 * The rows are changed by hand, as the API changes them, and the flush the
 * API sends is sent by hand. Hermetic: the upstream is a local stub that
 * sends one chunk and then holds.
 */

/** Told, or at its end date: the bound promised. */
const BOUND_MS = 10_000;
/** Not told: the gateway reads once a minute. The bound promised. */
const NOT_TOLD_BOUND_MS = 70_000;
/**
 * How long a scene lets the stream flow before it stops the session. A body
 * joins its session's watch when it is one second old, and the watch reads
 * the session once as it starts. A session stopped before that would be
 * found by that first read, which proves neither the flush nor the tick.
 */
const WELL_JOINED_MS = 2_500;
/** How far ahead a scene about the end date puts it. */
const ENDS_IN_MS = 4_000;
const FIRST = "data: one\n\n";
const NEVER_SENT = "data: never\n\n";
const SECRET = "sk-e2e-stream-end";

/** How a streamed answer finished, as the client saw it. */
interface Finished {
  readonly how: "whole" | "broken";
  readonly body: string;
}

interface Streaming {
  readonly status: number;
  /** Resolves when `text` has arrived. */
  received(text: string): Promise<void>;
  readonly finished: Promise<Finished>;
}

type Door = "the plain proxy door" | "a CONNECT" | "the address form";
const DOORS: ReadonlyArray<Door> = [
  "the plain proxy door",
  "a CONNECT",
  "the address form",
];

/** Collects a body and says how it finished. */
const collector = () => {
  let body = "";
  const waiting = new Set<() => void>();
  let finish: (finished: Finished) => void = () => undefined;
  const finished = new Promise<Finished>((done) => {
    finish = done;
  });
  return {
    add: (chunk: Buffer | string) => {
      body += chunk.toString();
      for (const check of waiting) check();
    },
    end: (how: Finished["how"]) => finish({ how, body }),
    received: (text: string) =>
      new Promise<void>((done) => {
        const check = () => {
          if (!body.includes(text)) return;
          waiting.delete(check);
          done();
        };
        waiting.add(check);
        check();
      }),
    finished,
  };
};

/** Through the plain proxy door, with node's own client. */
const plainDoor = (
  gatewayOrigin: string,
  url: string,
  token: string,
): Promise<Streaming> =>
  new Promise((resolve, reject) => {
    const gateway = new URL(gatewayOrigin);
    const got = collector();
    const req = httpRequest(
      {
        host: gateway.hostname,
        port: gateway.port,
        method: "GET",
        path: url,
        headers: {
          host: new URL(url).host,
          "proxy-authorization": proxyAuthHeader(token),
        },
      },
      (res) => {
        res.on("data", got.add);
        // `complete` is false when the connection went before the body's
        // end: a chunked body with no last chunk.
        res.on("close", () => got.end(res.complete ? "whole" : "broken"));
        res.on("error", () => got.end("broken"));
        resolve({
          status: res.statusCode ?? 0,
          received: got.received,
          finished: got.finished,
        });
      },
    );
    req.on("error", reject);
    req.end();
  });

/** With undici: a CONNECT the gateway opens, or the address form. */
const undiciDoor = async (
  url: string,
  options: Parameters<typeof request>[1],
  after: () => Promise<void> = async () => undefined,
): Promise<Streaming> => {
  const res = await request(url, options);
  const got = collector();
  void (async () => {
    try {
      for await (const chunk of res.body) got.add(chunk as Buffer);
      got.end("whole");
    } catch {
      got.end("broken");
    } finally {
      await after();
    }
  })();
  return {
    status: res.statusCode,
    received: got.received,
    finished: got.finished,
  };
};

/** A stream of the scenario's session through `door`, its first chunk in. */
const openOne = async (
  cx: Cx,
  door: Door,
  chunks: ReadonlyArray<string>,
  gapMs: number,
  endsInMs?: number,
) => {
  const upstream: StubUpstream =
    door === "the plain proxy door"
      ? await cx.upstream()
      : await cx.upstreamTls();
  upstream.respondStream({ status: 200, chunks, gapMs });
  await cx.seed({
    withApiKey: true,
    permitAll: true,
    secrets: [
      { hostPattern: "127.0.0.1", headerName: "x-test-key", value: SECRET },
    ],
  });
  // Before the request, so the session it is judged on has this end date.
  const endsAt =
    endsInMs === undefined ? undefined : new Date(Date.now() + endsInMs);
  if (endsAt !== undefined) {
    await cx.db.prisma.agentSession.update({
      where: { id: cx.ids.session },
      data: { expiresAt: endsAt },
    });
  }
  const gw = await cx.startGateway({ env: PEPPER });
  const token = cx.ids.sessionToken;
  const path = "/v1/stream";
  let stream: Streaming;
  if (door === "the plain proxy door") {
    stream = await plainDoor(gw.origin, upstream.url(path), token);
  } else if (door === "a CONNECT") {
    const agent = new ProxyAgent({
      uri: gw.origin,
      token: proxyAuthHeader(token),
      requestTls: { ca: readFileSync(gw.caPath, "utf8") },
    });
    stream = await undiciDoor(
      `https://${upstream.authority}${path}`,
      { dispatcher: agent },
      () => agent.close(),
    );
  } else {
    stream = await undiciDoor(`${gw.origin}/r/${upstream.authority}${path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
  }
  expect(stream.status).toBe(200);
  await stream.received(FIRST);
  return { gw, stream, endsAt };
};

/** The stream is cut within the bound: a broken transfer, and nothing the
 * upstream had not sent. */
const expectCut = async (
  stream: Streaming,
  boundMs = BOUND_MS,
): Promise<number> => {
  const started = Date.now();
  const finished = await Promise.race([
    stream.finished,
    new Promise<never>((_, fail) =>
      setTimeout(
        () => fail(new Error("the stream was still open at the bound")),
        boundMs,
      ),
    ),
  ]);
  expect(finished).toEqual({ how: "broken", body: FIRST });
  return Date.now() - started;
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

/** One chunk, then the upstream holds for longer than any scene. */
const HOLDS = [[FIRST, NEVER_SENT], 300_000] as const;

describe.each(DOORS)("a response in flight and its session: %s", (door) => {
  scenario(
    "a live session's stream is not cut, and ends whole",
    async (cx) => {
      // Six seconds of stream: well past the moment the body joins the
      // session's watch, with a flush that changes nothing on the way.
      const chunks = Array.from(
        { length: 12 },
        (_, i) => `data: ${String(i)}\n\n`,
      );
      const { gw, stream } = await openOne(cx, door, [FIRST, ...chunks], 500);
      await stream.received(chunks[4] ?? "");
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      expect(await stream.finished).toEqual({
        how: "whole",
        body: [FIRST, ...chunks].join(""),
      });
    },
    30_000,
  );

  scenario(
    "told its session was ended, the stream is cut with a broken transfer",
    async (cx) => {
      const { gw, stream } = await openOne(cx, door, ...HOLDS);
      await wait(WELL_JOINED_MS);
      await endSession(cx.db.prisma, cx.ids.session);
      // As the API does when it ends a session.
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectCut(stream);
      await gw.waitForLog("response cut: its session stopped");
    },
    30_000,
  );

  scenario(
    "told its starter can no longer use the vault, the stream is cut",
    async (cx) => {
      const { gw, stream } = await openOne(cx, door, ...HOLDS);
      await wait(WELL_JOINED_MS);
      await suspendStarter(cx);
      // As the API does when it suspends a member.
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectCut(stream);
    },
    30_000,
  );

  scenario(
    "is cut at its session's end date, with nobody telling",
    async (cx) => {
      const { stream, endsAt } = await openOne(cx, door, ...HOLDS, ENDS_IN_MS);
      await expectCut(stream);
      // Not before its date.
      expect(Date.now()).toBeGreaterThanOrEqual(endsAt?.getTime() ?? Infinity);
    },
    30_000,
  );
});

describe("a response in flight and its session: nobody tells", () => {
  // One way in: the watch is the same one behind all three.
  scenario(
    "ended with nobody telling, the stream is cut within 70 seconds",
    async (cx) => {
      const { stream } = await openOne(cx, "a CONNECT", ...HOLDS);
      await wait(WELL_JOINED_MS);
      await endSession(cx.db.prisma, cx.ids.session);
      const took = await expectCut(stream, NOT_TOLD_BOUND_MS);
      // Found by the watch's read once a minute, not by its first read.
      expect(took).toBeGreaterThan(5_000);
    },
    NOT_TOLD_BOUND_MS + 30_000,
  );
});

/**
 * A 400 with no credential added is read to see whether it is really an
 * auth refusal. Only its head is read (8 KB, for 10 seconds at most), and
 * the rest streams like any answer: an upstream of the session's own
 * choosing cannot make the gateway hold a body that never ends, or keep a
 * request waiting on a few bytes for ever.
 */
describe("a 400 that no credential went to, and its body", () => {
  const KB4 = "x".repeat(4096);

  /** A 400 from a host the vault has nothing for, through the plain door. */
  const open400 = async (
    cx: Cx,
    chunks: ReadonlyArray<string>,
    gapMs: number,
  ) => {
    const upstream = await cx.upstream();
    upstream.respondStream({ status: 400, chunks, gapMs });
    await cx.seed({ withApiKey: true });
    const gw = await cx.startGateway();
    const asked = Date.now();
    const stream = await plainDoor(
      gw.origin,
      upstream.url("/v1/odd"),
      cx.ids.sessionToken,
    );
    return { gw, stream, headAfterMs: Date.now() - asked };
  };

  const broken = async (stream: Streaming): Promise<Finished["how"]> => {
    const finished = await Promise.race([
      stream.finished,
      new Promise<never>((_, fail) =>
        setTimeout(
          () => fail(new Error("the stream was still open at the bound")),
          BOUND_MS,
        ),
      ),
    ]);
    return finished.how;
  };

  scenario(
    "a body that never ends is passed on as it comes, and is cut with its session",
    async (cx) => {
      // 4 KB every 20 ms, for longer than the scene: it never ends here.
      const { gw, stream, headAfterMs } = await open400(
        cx,
        Array.from({ length: 20_000 }, () => KB4),
        20,
      );
      // The status came while the upstream was still sending: the gateway
      // did not wait for the body's end, which never comes.
      expect(stream.status).toBe(400);
      expect(headAfterMs).toBeLessThan(5_000);
      // And the bytes flow on to the client.
      await stream.received(KB4.repeat(32));
      await wait(WELL_JOINED_MS);
      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      expect(await broken(stream)).toBe("broken");
    },
    60_000,
  );

  scenario(
    "an upstream that sends a few bytes and holds is answered after 10 seconds, with those bytes",
    async (cx) => {
      const start = '{"error":"bad shape"}';
      const { gw, stream, headAfterMs } = await open400(
        cx,
        [start, NEVER_SENT],
        300_000,
      );
      expect(stream.status).toBe(400);
      expect(headAfterMs).toBeGreaterThan(9_000);
      expect(headAfterMs).toBeLessThan(15_000);
      await stream.received(start);
      await wait(WELL_JOINED_MS);
      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      expect(await broken(stream)).toBe("broken");
    },
    60_000,
  );
});
