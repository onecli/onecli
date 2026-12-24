import { readFileSync } from "node:fs";
import type { ConnectionOptions } from "node:tls";
import pg from "pg";
import { z } from "zod";
import { logger } from "./logger";

/**
 * Change signals from the gateway, heard on one PostgreSQL connection.
 *
 * The gateway writes the request log and the API reads it, so the API never
 * sees a request happen. After each write the gateway sends one `NOTIFY`
 * for each vault on {@link CHANGE_CHANNEL} (its `telemetry::changes`). This
 * file listens there, on a connection of its own: a connection from a pool
 * cannot hold a `LISTEN`.
 *
 * A signal says where to look, never what is there, and it is not trusted:
 * whatever can reach the database can send one. So it is read strictly
 * here, and whoever acts on it still checks its own caller against the
 * database (`services/change-feed.ts`).
 *
 * Signals are not kept: one sent while the connection is down is gone. So
 * each time `LISTEN` is in force again the caller is told (`onListening`),
 * and tells its own readers to read again.
 */

/** The channel the gateway notifies on. */
export const CHANGE_CHANNEL = "onecli_changes";

/** An id, as a `/v2` path takes one. */
const id = z.string().min(1).max(64);

/**
 * The whole message. A key more, a key less or another version is refused,
 * so a later field is never read by code that does not know what it means.
 */
const signalSchema = z.strictObject({ v: z.literal(1), org: id, vault: id });

/** A vault whose request log changed, and its organization. */
export interface ChangeSignal {
  organizationId: string;
  vaultId: string;
}

/** Reads a received message. `null` for any other shape or version. */
export const parseChangeSignal = (payload: string): ChangeSignal | null => {
  let message: unknown;
  try {
    message = JSON.parse(payload);
  } catch {
    return null;
  }
  const parsed = signalSchema.safeParse(message);
  return parsed.success
    ? { organizationId: parsed.data.org, vaultId: parsed.data.vault }
    : null;
};

/** How the connection is secured. */
type Tls = "off" | "preferred" | "required" | "verified";

/**
 * What `DATABASE_URL` asks for. It names no mode in most installs, and the
 * other readers of that URL then prefer TLS and take what the server has.
 * `sslaccept=strict` is that URL's own way to ask for a checked
 * certificate.
 */
const tlsOf = (params: URLSearchParams): Tls => {
  const mode = params.get("sslmode");
  if (mode === "disable" && params.get("sslaccept") !== "strict") return "off";
  if (
    mode === "verify-ca" ||
    mode === "verify-full" ||
    params.get("sslaccept") === "strict"
  )
    return "verified";
  if (mode === "require") return "required";
  if (mode === null || mode === "prefer") return "preferred";
  throw new Error("Unsupported listener TLS mode");
};

/**
 * The file of the authority that signed the server's certificate, when the
 * URL names one: a private one is in no system's list. The gateway reads it
 * as `sslrootcert`. The database client reads it as `sslcert`, which to
 * others is the caller's own certificate, so that name counts only beside
 * the client's own `sslaccept`.
 */
const authorityFileOf = (params: URLSearchParams): string | null =>
  params.get("sslrootcert") ||
  (params.get("sslaccept") === "strict" ? params.get("sslcert") : null) ||
  null;

/** What each mode tries, in order: `ssl` as the driver takes it. */
const tlsAttemptsOf = (
  params: URLSearchParams,
): readonly (boolean | ConnectionOptions)[] => {
  const tls = tlsOf(params);
  if (tls === "off") return [false];
  if (tls === "verified") {
    const file = authorityFileOf(params);
    return [file === null ? true : { ca: readFileSync(file, "utf8") }];
  }
  const unchecked = { rejectUnauthorized: false };
  // Preferred: TLS when the server has it, else none.
  return tls === "required" ? [unchecked] : [unchecked, false];
};

/** Named in `pg_stat_activity`, so an operator can tell the connection. */
export const LISTENER_APPLICATION_NAME = "onecli-api-changes";

const CONNECT_TIMEOUT_MS = 10_000;
/** A statement that takes longer fails: the connection is then dropped. */
const QUERY_TIMEOUT_MS = 10_000;

/**
 * The connections to try for a database URL, in order: one for each way
 * its TLS mode allows. The URL is read piece by piece, so the parameters
 * only another client knows (`schema`, `connection_limit`) are left out
 * instead of being sent to the server, which would refuse them.
 */
export const listenConfigsOf = (databaseUrl: string): pg.ClientConfig[] => {
  const url = new URL(databaseUrl);
  const target = {
    // `?host=` names a socket directory, and then stands for the host.
    host:
      url.searchParams.get("host") ||
      decodeURIComponent(url.hostname).replace(/^\[|\]$/g, ""),
    port: url.port ? Number(url.port) : 5432,
    user: decodeURIComponent(url.username),
    password: url.password ? decodeURIComponent(url.password) : undefined,
    database: decodeURIComponent(url.pathname.slice(1)),
    application_name: LISTENER_APPLICATION_NAME,
    keepAlive: true,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    query_timeout: QUERY_TIMEOUT_MS,
  };
  return tlsAttemptsOf(url.searchParams).map((ssl) => ({ ...target, ssl }));
};

/** The part of the driver's client a listener uses. */
export interface ListenConnection {
  connect(): Promise<unknown>;
  query(text: string): Promise<unknown>;
  end(): Promise<void>;
  on(
    event: "notification",
    listener: (message: Pick<pg.Notification, "channel" | "payload">) => void,
  ): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "end", listener: () => void): unknown;
}

export interface ChangeListener {
  /** Stops listening for good and closes the connection. */
  close(): Promise<void>;
}

export interface ListenForChanges {
  databaseUrl: string;
  onSignal: (signal: ChangeSignal) => void;
  /**
   * `LISTEN` is in force, for the first time or again. A signal sent before
   * now may have been missed.
   */
  onListening: () => void;
  /** How a connection is made. Tests pass their own. */
  connect?: (config: pg.ClientConfig) => ListenConnection;
}

/** How long after a connection is lost the next one is tried. */
export const RETRY_MIN_MS = 500;
/** The longest wait between two tries. It doubles up to here. */
export const RETRY_MAX_MS = 30_000;
/**
 * How often a listening connection is asked whether it is still there. A
 * peer that went away without closing says nothing by itself.
 */
export const ALIVE_CHECK_MS = 30_000;

const log = logger.child({ component: "change-listener" });

const ignore = () => undefined;

/** The connections to try, or none when the URL, or the certificate file it
 *  names, cannot be read. */
const configsOf = (databaseUrl: string): pg.ClientConfig[] => {
  try {
    return listenConfigsOf(databaseUrl);
  } catch {
    // Never the URL: it holds the password.
    log.warn(
      "the database URL, or the certificate file it names, cannot be read to listen on: live updates are off",
    );
    return [];
  }
};

/**
 * Closes a connection without waiting for it: a peer that went away
 * without closing would never answer, and the next connection must not
 * wait on the last.
 */
const hangUp = (connection: ListenConnection): void => {
  void connection.end().catch(ignore);
};

/**
 * Listens for change signals until closed. A connection that cannot be
 * made, or is lost, is made again by itself, after a wait that grows while
 * it keeps failing. Nothing here throws to the caller: with no connection
 * there are no signals, and everything else works as before. A URL that
 * cannot be read is one warning and no connection at all.
 */
export const listenForChanges = ({
  databaseUrl,
  onSignal,
  onListening,
  connect = (config) => new pg.Client(config),
}: ListenForChanges): ChangeListener => {
  const configs = configsOf(databaseUrl);
  if (configs.length === 0) return { close: async () => undefined };
  let closed = false;
  /** Ends the wait, or the connection in hand: whichever is running. */
  let interrupt: () => void = ignore;
  /** A message of another shape is said once, not once a request. */
  let refused = false;

  /**
   * Calls the caller. What it throws stops here: an error that left a
   * socket's own listener would end the process, for a signal.
   */
  const tell = (caller: () => void): void => {
    try {
      caller();
    } catch {
      log.error("a change signal's reader failed");
    }
  };

  /** One connection that listens. Throws when it could not be made. */
  const listenWith = async (config: pg.ClientConfig) => {
    const connection = connect(config);
    let drop: () => void = ignore;
    const lost = new Promise<void>((resolve) => {
      drop = resolve;
    });
    // Before `connect`: an error nobody listens for would end the process.
    connection.on("error", drop);
    connection.on("end", drop);
    // Before `LISTEN`: a signal can arrive with its answer.
    connection.on("notification", ({ channel, payload }) => {
      if (channel !== CHANGE_CHANNEL || payload === undefined) return;
      const signal = parseChangeSignal(payload);
      if (signal) return tell(() => onSignal(signal));
      if (refused) return;
      refused = true;
      // Never what was sent: only that it was not a change signal.
      log.warn("a change signal of another shape was dropped");
    });
    try {
      try {
        await connection.connect();
      } catch (err) {
        // Only pg's SSL negotiation refusal allows a preferred-mode retry.
        // Server errors have a code. Never downgrade after LISTEN fails.
        if (
          err instanceof Error &&
          !("code" in err) &&
          err.message === "The server does not support SSL connections"
        ) {
          hangUp(connection);
          return null;
        }
        throw err;
      }
      // A constant, never a value: an identifier cannot be bound.
      await connection.query(`LISTEN ${CHANGE_CHANNEL}`);
    } catch (err) {
      hangUp(connection);
      throw err;
    }
    return { connection, lost, drop };
  };

  /**
   * The first of the URL's connections that listens. `null` when none
   * does: said once a streak, since the next tries fail the same way.
   */
  const listen = async (streak: number) => {
    for (const config of configs) {
      try {
        const result = await listenWith(config);
        if (result) return result;
      } catch {
        break;
      }
    }
    if (streak === 0)
      log.warn(
        "the change listener cannot connect: live updates wait until it can",
      );
    return null;
  };

  const wait = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      interrupt = () => {
        clearTimeout(timer);
        resolve();
      };
    });

  /** Tells the caller, then stays until the connection is lost. */
  const stayOn = async ({
    connection,
    lost,
    drop,
  }: NonNullable<Awaited<ReturnType<typeof listenWith>>>) => {
    log.info("listening for change signals");
    tell(onListening);
    interrupt = drop;
    const alive = setInterval(() => {
      connection.query("SELECT 1").catch(drop);
    }, ALIVE_CHECK_MS);
    await lost;
    clearInterval(alive);
    if (!closed) log.warn("the change listener lost its connection");
  };

  const run = async () => {
    // How many tries in a row made no connection.
    let failures = 0;
    while (!closed) {
      const listening = await listen(failures);
      failures = listening ? 0 : failures + 1;
      if (listening) {
        if (!closed) await stayOn(listening);
        hangUp(listening.connection);
      }
      if (closed) return;
      await wait(Math.min(RETRY_MAX_MS, RETRY_MIN_MS * 2 ** failures));
    }
  };

  const running = run();
  return {
    close: async () => {
      closed = true;
      interrupt();
      await running;
    },
  };
};
