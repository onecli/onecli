import { afterAll, beforeAll, describe, expect } from "vitest";

import { flushVaultCache } from "../src/control.js";
import { e2eConfig } from "../src/env.js";
import {
  errorOf,
  message,
  openWireSession,
  type ServerMessage,
  type WireSession,
} from "../src/pg-wire.js";
import {
  startPostgresTarget,
  TARGET_ROLES,
  TARGET_TABLE,
  type PostgresTarget,
} from "../src/postgres.js";
import { scenario, type Cx } from "../src/scenario.js";
import { endSession } from "../src/session.js";

/**
 * An open database connection does not outlive its agent session, through
 * the real binary and a real PostgreSQL.
 *
 * A statement is judged when it is sent, and the session is read again for
 * each one. But a connection that sends nothing more is never asked again,
 * and it can still be sent data: after `LISTEN`, every `NOTIFY` of another
 * client reaches it. So the gateway watches the session for as long as the
 * connection is open, on the watch an open WebSocket has
 * (`websocket-session-end.test.ts`): told by a flush of the vault, closed
 * within 10 seconds. Not told, within 70. Run out, at the end date.
 *
 * Closed means a FATAL the client shows, with the session's reason, and
 * then nothing more.
 *
 * The same holds while a statement runs: see the second half of the file.
 *
 * The rows are changed by hand, as the API changes them, and the flush the
 * API sends is sent by hand.
 */

/** Told, or at its end date: the bound promised. */
const BOUND_MS = 10_000;
/** Not told: the gateway reads once a minute. The bound promised. */
const NOT_TOLD_BOUND_MS = 70_000;
/** How far ahead a scene about the end date puts it. */
const ENDS_IN_MS = 4_000;
const CHANNEL = "e2e_news";
/** What the door says for a session that is over, and for a paused one:
 * the HTTP doors' sentences, with what happened to the connection. */
const OVER =
  "This agent session has ended or run out. OneCLI closed the connection. Do not retry with this token: ask your person to start a new session.";
const PAUSED =
  "This agent session is paused: what started it cannot use its vault now. OneCLI closed the connection. It works again when it can. Tell your person.";
const GATEWAY = { env: { GATEWAY_ALLOW_PRIVATE_DESTINATIONS: "127.0.0.1" } };

let target: PostgresTarget | undefined;

beforeAll(async () => {
  if (e2eConfig() !== null) target = await startPostgresTarget();
}, 120_000);

afterAll(async () => {
  await target?.stop();
});

const theTarget = (): PostgresTarget => {
  if (target === undefined) throw new Error("no PostgreSQL target");
  return target;
};

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

const world = () => ({
  appConnections: [
    {
      provider: "postgres",
      label: "orders-db",
      credentials: {
        host: "127.0.0.1",
        port: String(theTarget().port),
        database: "postgres",
        ...TARGET_ROLES.scram,
        sslmode: "require",
      },
    },
  ],
  rules: [
    {
      name: "allow-everything",
      action: "allow" as const,
      targets: [{ kind: "connection" as const, connectionIndex: 0 }],
    },
  ],
  permitAll: true,
  withApiKey: true,
});

/** A database connection of the scenario's session, through the gateway. */
const openOne = async (cx: Cx, endsInMs?: number) => {
  await cx.seed(world());
  // Before the login, so the session it opens on has this end date.
  const endsAt =
    endsInMs === undefined ? undefined : new Date(Date.now() + endsInMs);
  if (endsAt !== undefined) {
    await cx.db.prisma.agentSession.update({
      where: { id: cx.ids.session },
      data: { expiresAt: endsAt },
    });
  }
  const gw = await cx.startGateway(GATEWAY);
  const session = await openWireSession({
    port: gw.port,
    user: `${cx.ids.vault}-conn-0`,
    token: cx.ids.sessionToken,
    // The client's own patience: longer than any scene is quiet.
    timeoutMs: 120_000,
  });
  return { gw, session, endsAt };
};

/** Another client of the same database says something every second. */
const startNews = () => {
  let sent = 0;
  let running = true;
  const loop = (async () => {
    while (running) {
      sent += 1;
      await theTarget().exec(`NOTIFY ${CHANNEL}, 'news-${String(sent)}'`);
      await wait(1_000);
    }
  })();
  return {
    stop: async () => {
      running = false;
      await loop;
    },
  };
};

/** A connection that listens, with its first notification already in. */
const listening = async (cx: Cx, endsInMs?: number) => {
  const open = await openOne(cx, endsInMs);
  const done = await open.session.batch(message.query(`LISTEN ${CHANNEL}`));
  expect(done.commands).toEqual(["LISTEN"]);
  const news = startNews();
  expect((await open.session.next()).tag).toBe("A");
  return { ...open, news };
};

/** Everything the connection is sent until the gateway closes it. */
const untilClosed = async (session: WireSession): Promise<ServerMessage[]> => {
  const got: ServerMessage[] = [];
  for (;;) {
    try {
      got.push(await session.next());
    } catch {
      return got;
    }
  }
};

/**
 * The connection is closed within the bound: the last thing it is sent is
 * a FATAL 28000 whose text holds `reason`, and before it only news.
 */
const expectClosed = async (
  session: WireSession,
  reason: string,
  boundMs = BOUND_MS,
): Promise<number> => {
  const started = Date.now();
  const got = await Promise.race([
    untilClosed(session),
    new Promise<never>((_, fail) =>
      setTimeout(
        () => fail(new Error("the connection was still open at the bound")),
        boundMs,
      ),
    ),
  ]);
  const last = got.at(-1);
  expect(last?.tag).toBe("E");
  const fatal = errorOf(last?.body ?? Buffer.alloc(0));
  expect(fatal).toMatchObject({ severity: "FATAL", code: "28000" });
  expect(fatal.message).toBe(reason);
  expect(got.slice(0, -1).map((m) => m.tag)).toEqual(
    got.slice(0, -1).map(() => "A"),
  );
  return Date.now() - started;
};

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

describe("an open database connection and its session", () => {
  scenario(
    "a live session's listening connection is not closed, and still runs statements",
    async (cx) => {
      const { gw, session, news } = await listening(cx);
      try {
        // A flush with nothing changed reads the session and closes nothing.
        await flushVaultCache(gw.origin, cx.ids.apiKey);
        for (let i = 0; i < 4; i++) {
          expect((await session.next()).tag).toBe("A");
        }
        await news.stop();
        const after = await session.batch(message.query("SELECT 1"));
        expect(after.rows).toEqual([["1"]]);
      } finally {
        await news.stop();
        session.close();
      }
    },
    30_000,
  );

  scenario(
    "told its session was ended, a listening connection is closed and hears no more",
    async (cx) => {
      const { gw, session, news } = await listening(cx);
      try {
        await endSession(cx.db.prisma, cx.ids.session);
        // As the API does when it ends a session.
        await flushVaultCache(gw.origin, cx.ids.apiKey);
        await expectClosed(session, OVER);
      } finally {
        await news.stop();
      }
    },
    30_000,
  );

  scenario(
    "told its starter can no longer use the vault, it is closed and told paused",
    async (cx) => {
      const { gw, session, news } = await listening(cx);
      try {
        await suspendStarter(cx);
        // As the API does when it suspends a member.
        await flushVaultCache(gw.origin, cx.ids.apiKey);
        await expectClosed(session, PAUSED);
      } finally {
        await news.stop();
      }
    },
    30_000,
  );

  scenario(
    "is closed at its session's end date, with nobody telling",
    async (cx) => {
      const { session, news, endsAt } = await listening(cx, ENDS_IN_MS);
      try {
        await expectClosed(session, OVER);
        // Not before its date.
        expect(Date.now()).toBeGreaterThanOrEqual(
          endsAt?.getTime() ?? Infinity,
        );
      } finally {
        await news.stop();
      }
    },
    30_000,
  );

  scenario(
    "given more time and not told, it is not closed at its old date",
    async (cx) => {
      const { session, news } = await listening(cx, ENDS_IN_MS);
      try {
        await cx.db.prisma.agentSession.update({
          where: { id: cx.ids.session },
          data: { expiresAt: new Date(Date.now() + 3_600_000) },
        });
        // Past the old date, it still hears the news. No statement is
        // sent here: one would be judged on the cached session, which
        // nobody told about the new date, and that is another rule.
        const until = Date.now() + ENDS_IN_MS + 3_000;
        while (Date.now() < until) {
          expect((await session.next()).tag).toBe("A");
        }
      } finally {
        await news.stop();
        session.close();
      }
    },
    30_000,
  );

  scenario(
    "a connection that only sits there is closed too",
    async (cx) => {
      const { gw, session } = await openOne(cx);
      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectClosed(session, OVER);
    },
    30_000,
  );

  scenario(
    "ended with nobody telling, it is closed within 70 seconds",
    async (cx) => {
      const { session, news } = await listening(cx);
      try {
        await endSession(cx.db.prisma, cx.ids.session);
        const took = await expectClosed(session, OVER, NOT_TOLD_BOUND_MS);
        // Found by the watch's read once a minute, not by its first read.
        expect(took).toBeGreaterThan(5_000);
      } finally {
        await news.stop();
      }
    },
    NOT_TOLD_BOUND_MS + 30_000,
  );
});

/**
 * During a statement. A statement can run for hours and send rows without
 * end, so the session is watched while it runs too. When the session
 * stops, the gateway sends the server a cancel for that backend (with the
 * key only the gateway holds), tells the client, and closes both ends.
 * Closing the socket alone would leave the statement running on the
 * database for nobody.
 */
describe("a statement in flight and its session", () => {
  let marks = 0;
  /** A comment that names one statement in the server's own list. */
  const mark = () => {
    marks += 1;
    return `e2e_flight_${String(process.pid)}_${String(marks)}`;
  };

  /** How many backends run a statement holding `marked` now. */
  const running = async (marked: string): Promise<number> =>
    Number(
      await theTarget().exec(
        `SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state = 'active' AND query LIKE '%${marked}%'`,
      ),
    );

  /** One COPY row: more than the client's receive buffer and the
   * gateway's send buffer can hold together, as they grow by themselves
   * (macOS: 4 MiB each; Linux defaults: tcp_rmem 6 MiB, tcp_wmem 4 MiB, so
   * 10 MiB), under the gateway's 16 MiB limit for one message. */
  const ROW_BYTES = 12 * 1024 * 1024;

  /** How many backends running `marked` wait to write to their client. */
  const writeWaits = async (marked: string): Promise<number> =>
    Number(
      await theTarget().exec(
        `SELECT count(*) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state = 'active' AND wait_event = 'ClientWrite' AND query LIKE '%${marked}%'`,
      ),
    );

  const until = async (
    what: string,
    check: () => Promise<boolean>,
    withinMs = 10_000,
  ): Promise<void> => {
    const deadline = Date.now() + withinMs;
    while (!(await check())) {
      if (Date.now() > deadline) throw new Error(`never: ${what}`);
      await wait(200);
    }
  };

  /**
   * Until `check` holds at every read for `forMs`. A server that streams
   * fast waits to write (ClientWrite) for a moment now and then while the
   * gateway still relays: one sighting is not a gateway stuck on its
   * client.
   */
  const holdsFor = async (
    what: string,
    check: () => Promise<boolean>,
    withinMs: number,
    forMs = 2_000,
  ): Promise<void> => {
    let since: number | undefined;
    await until(
      `${what}, at every read for ${String(forMs)} ms`,
      async () => {
        if (!(await check())) {
          since = undefined;
          return false;
        }
        since ??= Date.now();
        return Date.now() - since >= forMs;
      },
      withinMs,
    );
  };

  /** A connection with `sql` sent and running on the server. */
  const inFlight = async (
    cx: Cx,
    sql: (marked: string) => string,
    endsInMs?: number,
  ) => {
    const open = await openOne(cx, endsInMs);
    const marked = mark();
    open.session.send(message.query(sql(marked)));
    await until("the statement runs on the server", async () => {
      return (await running(marked)) === 1;
    });
    return { ...open, marked };
  };

  const stoppedOnServer = (marked: string) =>
    until("the statement is gone from the server", async () => {
      return (await running(marked)) === 0;
    });

  const SLEEPS = (marked: string) => `SELECT pg_sleep(300) /* ${marked} */`;

  /**
   * The backend whose last statement holds `marked`, running or not: its
   * state, what it waits for, and that statement. Empty when it is gone.
   */
  const backend = (marked: string): Promise<string> =>
    theTarget().exec(
      `SELECT state || ' ' || coalesce(wait_event, '-') || ' ' || query FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND query LIKE '%${marked}%'`,
    );

  /** Locks held on the suite's table, by anyone. */
  const locks = async (): Promise<number> =>
    Number(
      await theTarget().exec(
        `SELECT count(*) FROM pg_locks WHERE relation = '${TARGET_TABLE}'::regclass`,
      ),
    );

  /** A connection inside a transaction that wrote row `id`. */
  const inTransaction = async (cx: Cx, id: number) => {
    const open = await openOne(cx);
    const marked = mark();
    const begun = await open.session.batch(
      message.query(
        `BEGIN; INSERT INTO ${TARGET_TABLE} VALUES (${String(id)}) /* ${marked} */`,
      ),
    );
    expect(begun.errors).toEqual([]);
    expect(begun.status).toBe("T");
    expect(await locks()).toBeGreaterThan(0);
    return { ...open, marked };
  };

  /** The server ended the transaction: no backend, no lock, no row. */
  const transactionGone = async (marked: string, id: number) => {
    await until(
      "the backend is gone from the server",
      async () => (await backend(marked)) === "",
      BOUND_MS,
    );
    expect(await locks()).toBe(0);
    expect(
      await theTarget().exec(
        `SELECT count(*) FROM ${TARGET_TABLE} WHERE id = ${String(id)}`,
      ),
    ).toBe("0");
  };

  scenario(
    "a live session's long statement is not cut",
    async (cx) => {
      const { gw, session } = await inFlight(
        cx,
        (marked) => `SELECT pg_sleep(6), 7 /* ${marked} */`,
      );
      try {
        // A flush with nothing changed reads the session and stops nothing.
        await flushVaultCache(gw.origin, cx.ids.apiKey);
        const done = await session.untilReady();
        expect(done.errors).toEqual([]);
        expect(done.rows.map((row) => row[1])).toEqual(["7"]);
      } finally {
        session.close();
      }
    },
    30_000,
  );

  scenario(
    "told its session was ended, the statement is stopped on the server and the client is told",
    async (cx) => {
      const { gw, session, marked } = await inFlight(cx, SLEEPS);
      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectClosed(session, OVER);
      await stoppedOnServer(marked);
      await gw.waitForLog("database statement stopped: its session stopped");
    },
    30_000,
  );

  scenario(
    "told its starter can no longer use the vault, the statement is stopped and told paused",
    async (cx) => {
      const { gw, session, marked } = await inFlight(cx, SLEEPS);
      await suspendStarter(cx);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectClosed(session, PAUSED);
      await stoppedOnServer(marked);
    },
    30_000,
  );

  scenario(
    "is stopped at its session's end date, with nobody telling",
    async (cx) => {
      const { session, marked, endsAt } = await inFlight(
        cx,
        SLEEPS,
        ENDS_IN_MS,
      );
      await expectClosed(session, OVER);
      expect(Date.now()).toBeGreaterThanOrEqual(endsAt?.getTime() ?? Infinity);
      await stoppedOnServer(marked);
    },
    30_000,
  );

  scenario(
    "a write in flight is rolled back: its row is not there",
    async (cx) => {
      const id = 424_242;
      const { gw, session, marked } = await inFlight(
        cx,
        (m) =>
          `INSERT INTO ${TARGET_TABLE} SELECT ${String(id)} FROM (SELECT pg_sleep(300)) AS waited /* ${m} */`,
      );
      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectClosed(session, OVER);
      await stoppedOnServer(marked);
      expect(
        await theTarget().exec(
          `SELECT count(*) FROM ${TARGET_TABLE} WHERE id = ${String(id)}`,
        ),
      ).toBe("0");
    },
    30_000,
  );

  scenario(
    "a COPY TO STDOUT that never ends is stopped",
    async (cx) => {
      const { gw, session, marked } = await inFlight(
        cx,
        (m) =>
          `COPY (SELECT generate_series(1, 2000000000)) TO STDOUT /* ${m} */`,
      );
      // Rows are flowing: read some, keeping none.
      let rows = 0;
      let last: ServerMessage | undefined;
      const drained = (async () => {
        for (;;) {
          try {
            last = await session.next();
            if (last.tag === "d") rows += 1;
          } catch {
            return;
          }
        }
      })();
      await until("rows arrive", async () => rows > 10_000);
      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await Promise.race([
        drained,
        new Promise<never>((_, fail) =>
          setTimeout(
            () => fail(new Error("the copy was still flowing at the bound")),
            BOUND_MS,
          ),
        ),
      ]);
      await stoppedOnServer(marked);
      // The client is told why when what it was sent ended on a whole
      // message. A client cut in the middle of one is told nothing more.
      if (last?.tag === "E") {
        expect(errorOf(last.body)).toMatchObject({
          severity: "FATAL",
          code: "28000",
          message: OVER,
        });
      }
    },
    60_000,
  );

  scenario(
    "a client that stops reading does not keep its statement running",
    async (cx) => {
      const { gw, session } = await openOne(cx);
      const marked = mark();
      // The client reads nothing from here. Each row is one message larger
      // than every buffer between them can hold (ROW_BYTES): the gateway's
      // write of it cannot finish. With small rows a
      // buffer that grew let a write finish, and the gateway then heard the
      // stop without the watch this scene is about.
      session.pause();
      session.send(
        message.query(
          `COPY (SELECT repeat('x', ${String(ROW_BYTES)}) FROM generate_series(1, 1000000)) TO STDOUT /* ${marked} */`,
        ),
      );
      // The gateway waits on the client and so stops reading the server,
      // which waits to write.
      await holdsFor(
        "the server waits to write to the gateway (ClientWrite)",
        async () => (await writeWaits(marked)) === 1,
        30_000,
      );
      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await stoppedOnServer(marked);
      await gw.waitForLog("database statement stopped: its session stopped");
      // The client reads again: what was buffered, then the end.
      session.resume();
      await Promise.race([
        untilClosed(session),
        new Promise<never>((_, fail) =>
          setTimeout(
            () => fail(new Error("the connection was still open at the bound")),
            BOUND_MS,
          ),
        ),
      ]);
    },
    60_000,
  );

  scenario(
    "a COPY FROM STDIN half sent is stopped, and writes no row",
    async (cx) => {
      const ids = [535_351, 535_352, 535_353];
      const { gw, session } = await openOne(cx);
      const marked = mark();
      session.send(
        message.query(`COPY ${TARGET_TABLE} FROM STDIN /* ${marked} */`),
      );
      // CopyInResponse: the server waits for the client's rows.
      expect((await session.next()).tag).toBe("G");
      // Some rows, and no CopyDone.
      session.send(
        message.copyData(ids.map((id) => `${String(id)}\n`).join("")),
      );
      await until("the statement runs on the server", async () => {
        return (await running(marked)) === 1;
      });
      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectClosed(session, OVER);
      await stoppedOnServer(marked);
      expect(
        await theTarget().exec(
          `SELECT count(*) FROM ${TARGET_TABLE} WHERE id IN (${ids.join(", ")})`,
        ),
      ).toBe("0");
    },
    30_000,
  );

  scenario(
    "ended with nobody telling, the statement is stopped within 70 seconds",
    async (cx) => {
      const { session, marked } = await inFlight(cx, SLEEPS);
      await endSession(cx.db.prisma, cx.ids.session);
      const took = await expectClosed(session, OVER, NOT_TOLD_BOUND_MS);
      expect(took).toBeGreaterThan(5_000);
      await stoppedOnServer(marked);
    },
    NOT_TOLD_BOUND_MS + 30_000,
  );

  // The last answers of a finished unit are written to the client
  // like any others. A client that stopped reading just then held the
  // connection, its backend and its open transaction past the session's
  // end, with no limit.
  scenario(
    "a client that stopped reading does not keep a stopped session's transaction open",
    async (cx) => {
      const id = 434_343;
      const { gw, session, marked } = await inTransaction(cx, id);

      // Many small statements, each answered whole in one write, and far
      // more answers than the sockets between hold. The client reads none.
      const statements = 6_000;
      session.pause();
      session.send(
        ...Array.from({ length: statements }, (_, n) =>
          message.query(
            `SELECT repeat('x', 6000) /* ${marked} n=${String(n)} */`,
          ),
        ),
      );
      // The gateway is stuck on a write: the server ran some statements,
      // sits idle in the transaction, and is sent no more.
      let stuckAt = "";
      await until(
        "the answers pile up unread",
        async () => {
          const first = await backend(marked);
          await wait(1_500);
          stuckAt = await backend(marked);
          return first === stuckAt && stuckAt.startsWith("idle in transaction");
        },
        60_000,
      );
      const reached = Number(/n=(\d+)/.exec(stuckAt)?.[1] ?? "-1");
      expect(reached).toBeGreaterThanOrEqual(0);
      expect(reached).toBeLessThan(statements - 1);

      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await transactionGone(marked, id);
    },
    120_000,
  );

  // No read of the client and no write to it waits without the
  // session's watch. Each scene below is one place that did.

  // (a) After a refused unit with no Sync, the gateway reads on for the
  // Sync. A client that sends nothing more was waited for without end.
  scenario(
    "a client that owes a Sync and sends nothing does not keep a stopped session's transaction open",
    async (cx) => {
      const id = 444_444;
      const { gw, session, marked } = await inTransaction(cx, id);
      // A simple query inside an extended batch is never run. Flush, and
      // no Sync.
      session.send(
        message.parse("", "SELECT 1"),
        message.query("SELECT 1"),
        message.flush(),
      );
      const refused = await session.next();
      expect(refused.tag).toBe("E");
      expect(errorOf(refused.body).severity).toBe("ERROR");
      await wait(1_000);

      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      // Its last message was whole, so it is told why.
      await expectClosed(session, OVER);
      await transactionGone(marked, id);
    },
    30_000,
  );

  // The same for a unit the client never finishes: half a unit, then
  // nothing.
  scenario(
    "a client that sends half a unit and nothing more does not keep a stopped session's transaction open",
    async (cx) => {
      const id = 454_545;
      const { gw, session, marked } = await inTransaction(cx, id);
      session.send(message.parse("", "SELECT 1"));
      await wait(1_000);

      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectClosed(session, OVER);
      await transactionGone(marked, id);
    },
    30_000,
  );

  // (b) What the server sends between units (here, notifications) is
  // written to the client. One that stopped reading held that write.
  scenario(
    "a listener that stopped reading does not keep a stopped session's connection open",
    async (cx) => {
      const { gw, session } = await openOne(cx);
      const marked = mark();
      const listens = await session.batch(
        message.query(`LISTEN ${CHANNEL} /* ${marked} */`),
      );
      expect(listens.commands).toEqual(["LISTEN"]);
      session.pause();
      // Not held by reversal: with the stop watch on this write taken out
      // (`send_between_units`), it is still green in some runs. The
      // kernel grows the gateway's send buffer by itself, the blocked write
      // then finishes, and the gateway hears the stop between units. A
      // notification is at most 8000 bytes, so no single one outgrows the
      // buffers as scene "a client that stops reading" does. That arm is
      // held by the unit tests of the stop watch between statements in
      // crates/dbproxy-postgres/src/session.rs, with fixed small socket
      // buffers.
      //
      // 32 MB of news, more than the sockets between hold. Each one
      // differs: the server sends equal ones of a transaction once.
      await theTarget().exec(
        `SELECT count(pg_notify('${CHANNEL}', repeat('x', 7900) || n)) FROM generate_series(1, 4000) AS n`,
      );
      // The server itself waits to write to the gateway: the gateway reads
      // no more, because its own write to the client waits.
      await holdsFor(
        "the news piles up unread",
        async () => (await backend(marked)).includes(" ClientWrite "),
        60_000,
      );

      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await until(
        "the backend is gone from the server",
        async () => (await backend(marked)) === "",
        BOUND_MS,
      );
    },
    120_000,
  );

  // (c) A refused statement is answered by the gateway itself. A client
  // that stopped reading held that write.
  scenario(
    "refused statements nobody reads do not keep a stopped session's transaction open",
    async (cx) => {
      const id = 464_646;
      const { gw, session, marked } = await inTransaction(cx, id);
      session.pause();
      // Each one is refused (it switches the role), and its refusal is
      // written to the client. Sent in pieces, so what the gateway has not
      // taken yet can be read off the socket.
      const pad = "x".repeat(1_000);
      const piece = Buffer.concat(
        Array.from({ length: 50 }, () =>
          message.query(`SET ROLE postgres /* ${pad} */`),
        ),
      );
      for (let sent = 0; sent < 1_200; sent += 1) session.send(piece);
      // The gateway takes no more statements while some are still unsent:
      // its write of a refusal waits.
      await until(
        "the refusals pile up unread",
        async () => {
          const first = session.unsent();
          await wait(1_500);
          return first > 0 && session.unsent() === first;
        },
        120_000,
      );
      expect(await backend(marked)).toContain("idle in transaction");

      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await transactionGone(marked, id);
    },
    180_000,
  );

  // A unit that ends in Flush has no ReadyForQuery to wait for, so
  // the gateway goes back to waiting between units while its statement
  // runs. Closing the connection does not stop a statement on the server.
  scenario(
    "told its session was ended, a statement sent with Flush is stopped on the server and the client is told",
    async (cx) => {
      const { gw, session } = await openOne(cx);
      const marked = mark();
      session.send(
        message.parse("", SLEEPS(marked)),
        message.bind("", ""),
        message.execute(""),
        message.flush(),
      );
      await until("the statement runs on the server", async () => {
        return (await running(marked)) === 1;
      });
      await endSession(cx.db.prisma, cx.ids.session);
      await flushVaultCache(gw.origin, cx.ids.apiKey);
      await expectClosed(session, OVER);
      await stoppedOnServer(marked);
      await gw.waitForLog("database statement stopped: its session stopped");
    },
    30_000,
  );
});
