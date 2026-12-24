import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type pg from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const logs = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("./logger", () => ({ logger: { child: () => logs } }));

import {
  ALIVE_CHECK_MS,
  CHANGE_CHANNEL,
  LISTENER_APPLICATION_NAME,
  RETRY_MAX_MS,
  RETRY_MIN_MS,
  listenConfigsOf,
  listenForChanges,
  parseChangeSignal,
} from "./change-listener";
import type { ListenConnection } from "./change-listener";

/**
 * The API's side of the change signal: what it takes for one, which
 * connection it listens on, and that it comes back by itself. The driver
 * is a stand-in here. The real one, against a real database, is in
 * `openapi/changes.pg.test.ts`.
 */

describe("parseChangeSignal", () => {
  it("reads the gateway's message", () => {
    expect(
      parseChangeSignal('{"v":1,"org":"org-1","vault":"vault-1"}'),
    ).toEqual({ organizationId: "org-1", vaultId: "vault-1" });
  });

  it.each([
    ["not JSON", "vault-1"],
    ["a list", '["org-1","vault-1"]'],
    ["no version", '{"org":"org-1","vault":"vault-1"}'],
    ["another version", '{"v":2,"org":"org-1","vault":"vault-1"}'],
    ["a version in words", '{"v":"1","org":"org-1","vault":"vault-1"}'],
    ["no vault", '{"v":1,"org":"org-1"}'],
    ["no organization", '{"v":1,"vault":"vault-1"}'],
    ["an empty id", '{"v":1,"org":"","vault":"vault-1"}'],
    ["an id that is not text", '{"v":1,"org":"org-1","vault":7}'],
    [
      "an id too long to be one",
      `{"v":1,"org":"org-1","vault":"${"v".repeat(65)}"}`,
    ],
    [
      "a key it does not know",
      '{"v":1,"org":"org-1","vault":"vault-1","session":"s-1"}',
    ],
  ])("refuses %s", (_what, payload) => {
    expect(parseChangeSignal(payload)).toBeNull();
  });
});

describe("listenConfigsOf", () => {
  it("reads the address piece by piece, and leaves out what only another client knows", () => {
    const [config, ...rest] = listenConfigsOf(
      "postgresql://app%40team:p%2Fss%3Aword@db.internal:6543/one%20cli?schema=public&connection_limit=5&sslmode=require",
    );
    expect(rest).toEqual([]);
    expect(config).toEqual({
      host: "db.internal",
      port: 6543,
      user: "app@team",
      password: "p/ss:word",
      database: "one cli",
      application_name: LISTENER_APPLICATION_NAME,
      keepAlive: true,
      connectionTimeoutMillis: 10_000,
      query_timeout: 10_000,
      ssl: { rejectUnauthorized: false },
    });
  });

  it("takes the usual port, and no password, when the URL names none", () => {
    const [config] = listenConfigsOf("postgresql://onecli@postgres/onecli");
    expect(config).toMatchObject({
      host: "postgres",
      port: 5432,
      user: "onecli",
      password: undefined,
      database: "onecli",
    });
  });

  it("reads an IPv6 host without its brackets, and a socket directory from ?host=", () => {
    expect(listenConfigsOf("postgresql://u:p@[::1]:5432/db")[0]?.host).toBe(
      "::1",
    );
    // The host in the URL only fills its place: `?host=` is where to go.
    expect(
      listenConfigsOf(
        "postgresql://u:p@localhost/db?host=/var/run/postgresql",
      )[0]?.host,
    ).toBe("/var/run/postgresql");
  });

  // What `ssl` is for each try, in order, as the driver takes it.
  it.each([
    ["no mode named", "", [{ rejectUnauthorized: false }, false]],
    ["prefer", "?sslmode=prefer", [{ rejectUnauthorized: false }, false]],
    ["disable", "?sslmode=disable", [false]],
    ["require", "?sslmode=require", [{ rejectUnauthorized: false }]],
    ["verify-full", "?sslmode=verify-full", [true]],
    ["verify-ca", "?sslmode=verify-ca", [true]],
    ["a strict certificate check", "?sslmode=require&sslaccept=strict", [true]],
  ])("with %s it tries TLS as that mode asks", (_mode, query, expected) => {
    const tries = listenConfigsOf(`postgresql://u:p@db/onecli${query}`);
    expect(tries.map((config) => config.ssl)).toEqual(expected);
  });
});

describe("listenConfigsOf, with a private certificate authority", () => {
  let folder: string;
  let file: string;
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "listener-ca-"));
    file = join(folder, "ca.pem");
    writeFileSync(file, "the authority's certificate");
  });
  afterEach(() => rmSync(folder, { recursive: true }));

  const sslOf = (query: string) =>
    listenConfigsOf(`postgresql://u:p@db/onecli?${query}`).map(
      (config) => config.ssl,
    );

  it("checks the server against the file, under the gateway's name for it and the database client's", () => {
    const checked = [{ ca: "the authority's certificate" }];
    expect(sslOf(`sslmode=verify-full&sslrootcert=${file}`)).toEqual(checked);
    expect(sslOf(`sslaccept=strict&sslcert=${file}`)).toEqual(checked);
  });

  it("does not take a caller's own certificate for an authority", () => {
    expect(sslOf(`sslmode=verify-full&sslcert=${file}`)).toEqual([true]);
  });

  it("never falls back to an unchecked connection when the file is not there", () => {
    expect(() =>
      sslOf(`sslmode=verify-full&sslrootcert=${file}.missing`),
    ).toThrow();
  });
});

/** A connection that does what the test tells it. */
class FakeConnection extends EventEmitter implements ListenConnection {
  readonly queries: string[] = [];
  ended = false;
  /** The next liveness check gets no answer. */
  gone = false;

  constructor(
    readonly config: pg.ClientConfig,
    private readonly refused: boolean,
  ) {
    super();
  }

  async connect(): Promise<void> {
    if (this.refused) throw new Error("connection refused");
  }

  async query(text: string): Promise<void> {
    this.queries.push(text);
    if (this.gone && text === "SELECT 1") throw new Error("Query read timeout");
  }

  async end(): Promise<void> {
    this.ended = true;
  }

  signal(payload: string, channel = CHANGE_CHANNEL): void {
    this.emit("notification", { channel, payload });
  }
}

describe("listenForChanges", () => {
  let made: FakeConnection[];
  /** Whether the connection made `nth` (from 0) is refused. */
  let refuses: (nth: number) => boolean;

  const listen = (
    databaseUrl = "postgresql://u:p@db/onecli?sslmode=disable",
  ) => {
    const onSignal = vi.fn();
    const onListening = vi.fn();
    const listener = listenForChanges({
      databaseUrl,
      onSignal,
      onListening,
      connect: (config) => {
        const connection = new FakeConnection(config, refuses(made.length));
        made.push(connection);
        return connection;
      },
    });
    return { listener, onSignal, onListening };
  };

  /** Lets what is already due happen: promises, and timers of no wait. */
  const settle = () => vi.advanceTimersByTimeAsync(0);

  const connectionAt = (nth: number): FakeConnection => {
    const connection = made[nth];
    if (!connection) throw new Error(`no connection ${nth} was made`);
    return connection;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    made = [];
    refuses = () => false;
    for (const log of Object.values(logs)) log.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("listens on the gateway's channel, and says when it does", async () => {
    const { onListening } = listen();
    await settle();
    expect(made).toHaveLength(1);
    expect(connectionAt(0).queries).toEqual([`LISTEN ${CHANGE_CHANNEL}`]);
    expect(onListening).toHaveBeenCalledOnce();
  });

  it("hands on a signal, and nothing from another channel", async () => {
    const { onSignal } = listen();
    await settle();
    connectionAt(0).signal('{"v":1,"org":"org-1","vault":"vault-1"}');
    connectionAt(0).signal('{"v":1,"org":"org-1","vault":"vault-2"}', "other");
    expect(onSignal.mock.calls).toEqual([
      [{ organizationId: "org-1", vaultId: "vault-1" }],
    ]);
  });

  it("drops a message of another shape, says so once, and never what it held", async () => {
    const { onSignal } = listen();
    await settle();
    connectionAt(0).signal(
      '{"v":9,"org":"PLANTED-org","vault":"PLANTED-vault"}',
    );
    connectionAt(0).signal("PLANTED-not-json");
    expect(onSignal).not.toHaveBeenCalled();
    expect(logs.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(logs.warn.mock.calls)).not.toContain("PLANTED");
  });

  it("a reader that throws stops neither the process nor the next signal", async () => {
    const { onSignal } = listen();
    await settle();
    onSignal.mockImplementationOnce(() => {
      throw new Error("a reader's own failure");
    });
    connectionAt(0).signal('{"v":1,"org":"org-1","vault":"vault-1"}');
    connectionAt(0).signal('{"v":1,"org":"org-1","vault":"vault-2"}');
    expect(onSignal).toHaveBeenCalledTimes(2);
    expect(logs.error).toHaveBeenCalledOnce();
  });

  it("never retries plaintext on an arbitrary failure or logs driver details", async () => {
    refuses = () => true;
    const { listener } = listen("postgresql://u:p@db/onecli");
    await settle();
    expect(made).toHaveLength(1);
    expect(logs.warn).toHaveBeenCalledWith(expect.any(String));
    await listener.close();
  });

  it("prefers TLS and takes a server that has none, without a warning", async () => {
    // The first try, with TLS, is refused: the server has none.
    vi.spyOn(FakeConnection.prototype, "connect").mockRejectedValueOnce(
      new Error("The server does not support SSL connections"),
    );
    const { onListening } = listen("postgresql://u:p@db/onecli");
    await settle();
    expect(made.map((connection) => connection.config.ssl)).toEqual([
      { rejectUnauthorized: false },
      false,
    ]);
    expect(connectionAt(0).ended).toBe(true);
    expect(onListening).toHaveBeenCalledOnce();
    expect(logs.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["its end", (connection: FakeConnection) => connection.emit("end")],
    [
      "an error",
      (connection: FakeConnection) =>
        connection.emit("error", new Error("terminating connection")),
    ],
  ])("after %s it listens again, and says so again", async (_what, lose) => {
    const { onListening } = listen();
    await settle();
    lose(connectionAt(0));
    await settle();
    expect(connectionAt(0).ended).toBe(true);
    expect(made).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS);
    expect(made).toHaveLength(2);
    expect(connectionAt(1).queries).toEqual([`LISTEN ${CHANGE_CHANNEL}`]);
    expect(onListening).toHaveBeenCalledTimes(2);
  });

  it("drops a connection that stopped answering", async () => {
    const { onListening } = listen();
    await settle();
    connectionAt(0).gone = true;
    await vi.advanceTimersByTimeAsync(ALIVE_CHECK_MS);
    expect(connectionAt(0).queries).toContain("SELECT 1");
    expect(connectionAt(0).ended).toBe(true);

    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS);
    expect(onListening).toHaveBeenCalledTimes(2);
  });

  it("keeps a connection that answers", async () => {
    listen();
    await settle();
    await vi.advanceTimersByTimeAsync(ALIVE_CHECK_MS * 3);
    expect(made).toHaveLength(1);
    expect(connectionAt(0).ended).toBe(false);
  });

  it("waits longer each time it cannot connect, up to the longest wait, and warns once", async () => {
    refuses = () => true;
    const { onListening } = listen();
    await settle();
    expect(made).toHaveLength(1);

    // Doubling from the shortest wait, then held at the longest.
    const waits = [
      1_000,
      2_000,
      4_000,
      8_000,
      16_000,
      RETRY_MAX_MS,
      RETRY_MAX_MS,
    ];
    for (const [tries, wait] of waits.entries()) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(made).toHaveLength(tries + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(made).toHaveLength(tries + 2);
    }
    expect(onListening).not.toHaveBeenCalled();
    expect(logs.warn).toHaveBeenCalledOnce();

    // Once it connects, the next loss is retried soon again.
    refuses = () => false;
    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS);
    expect(onListening).toHaveBeenCalledOnce();
    const listening = connectionAt(made.length - 1);
    listening.emit("end");
    await vi.advanceTimersByTimeAsync(RETRY_MIN_MS);
    expect(onListening).toHaveBeenCalledTimes(2);
  });

  it("once closed it ends its connection and makes no other", async () => {
    const { listener, onSignal } = listen();
    await settle();
    await listener.close();
    expect(connectionAt(0).ended).toBe(true);

    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS * 2);
    expect(made).toHaveLength(1);
    expect(onSignal).not.toHaveBeenCalled();
  });

  it("closed while it waits to try again, it does not try", async () => {
    refuses = () => true;
    const { listener } = listen();
    await settle();
    await listener.close();
    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS * 2);
    expect(made).toHaveLength(1);
  });

  it("a database URL it cannot read is one warning and no connection, and never the URL", async () => {
    const { listener, onListening } = listen("PLANTED-password is not a URL");
    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS * 2);
    expect(made).toHaveLength(0);
    expect(onListening).not.toHaveBeenCalled();
    expect(logs.warn).toHaveBeenCalledOnce();
    expect(JSON.stringify(logs.warn.mock.calls)).not.toContain("PLANTED");
    await listener.close();
  });
});
