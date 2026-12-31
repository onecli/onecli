import { request } from "undici";
import { expect, vi } from "vitest";

import { DOOR_SECRET, isRecord } from "./api.js";
import { GATEWAY_APP_URL } from "./gateway.js";
import { flattenHeaders, makeResponse, type HttpResponse } from "./http.js";
import { throughMitm } from "./mitm.js";
import { SIGN_IN_ENV } from "./person.js";
import { throughProxy } from "./proxy.js";
import type { Cx } from "./scenario.js";

/**
 * Kept calls, as an agent and the API meet them.
 *
 * A call that needs a person's approval and can be kept is answered at once
 * with `403 approval_pending`. The gateway sends it itself when a person
 * approves, and the agent collects the answer by sending the very same call
 * again. This module is the agent's three ways in, the answer it reads, and
 * the gateway's internal doors the API decides and reads through.
 */

/** A gateway whose internal doors are open. */
export const WITH_DOORS = {
  env: { GATEWAY_INTERNAL_SECRET: DOOR_SECRET, ...SIGN_IN_ENV },
} as const;

const SECRET_HEADER = { "x-gateway-secret": DOOR_SECRET };

/** A rule that asks a person for every call to the local stub. */
export const ASKS_FOR_STUB = {
  name: "needs-approval",
  action: "allow" as const,
  requireApproval: true,
  targets: [{ hostPattern: "127.0.0.1" }],
};

// ── The agent's side ───────────────────────────────────────────────────

/** The way a call comes in. The gateway sends a kept call by the same one. */
export type Door = "proxy" | "tunnel" | "address";

export const DOORS: ReadonlyArray<Door> = ["proxy", "tunnel", "address"];

/** The stub a door needs: the tunnel and the address form dial over TLS. */
export const needsTls = (door: Door): boolean => door !== "proxy";

/** One call of an agent, whatever door it takes. */
export interface AgentCall {
  readonly method?: "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

/** Where a call goes and whose it is. */
export interface Route {
  readonly gw: { readonly origin: string; readonly caPath: string };
  /** `127.0.0.1:<port>` of the upstream. */
  readonly authority: string;
  readonly token: string;
  readonly door: Door;
  /**
   * The proxy user name sent with the token, on the proxy and the tunnel.
   * `x` unless said, which asks for nothing. `service-<id>` names a
   * service, and `run-<id>` with `cmd-<line>` say the run of a command the
   * connection's calls belong to.
   */
  readonly user?: string;
}

/** How long a client waits for an answer. Longer than a held call waits on
 * its connection (180 seconds), so what a scene reads is the gateway's
 * answer. */
const CLIENT_PATIENCE_MS = 200_000;

/** Send one call by its door and read the whole answer. */
export const send = async (
  route: Route,
  call: AgentCall,
): Promise<HttpResponse> => {
  const method = call.method ?? "POST";
  if (route.door === "proxy") {
    return throughProxy(route.gw.origin, {
      method,
      url: `http://${route.authority}${call.path}`,
      token: route.token,
      user: route.user,
      headers: call.headers,
      body: call.body,
      timeoutMs: CLIENT_PATIENCE_MS,
    });
  }
  if (route.door === "tunnel") {
    return throughMitm(route.gw.origin, {
      authority: route.authority,
      path: call.path,
      method,
      token: route.token,
      user: route.user,
      caPath: route.gw.caPath,
      headers: call.headers,
      body: call.body,
    });
  }
  const res = await request(
    `${route.gw.origin}/r/${route.authority}${call.path}`,
    {
      method,
      headers: { ...call.headers, authorization: `Bearer ${route.token}` },
      body: call.body,
      headersTimeout: CLIENT_PATIENCE_MS,
    },
  );
  return makeResponse(
    res.statusCode,
    flattenHeaders(res.headers),
    await res.body.text(),
  );
};

/** A call on its way, which a scene expects to be left waiting. */
export interface Waiting {
  /** The answer, once the gateway gives one. */
  readonly answer: Promise<HttpResponse>;
}

/**
 * Prove nothing answers `answer` for `ms`: its connection waits. Wrapped in
 * an object, since an `async` function that returned the promise bare would
 * await it.
 */
export const expectWaits = async (
  answer: Promise<HttpResponse>,
  ms = 300,
): Promise<Waiting> => {
  let settled = false;
  void answer.then(
    () => (settled = true),
    () => (settled = true),
  );
  await new Promise((r) => setTimeout(r, ms));
  if (settled) {
    const got = await answer.then(
      (res) => `${String(res.status)} ${res.body}`,
      (error: unknown) => String(error),
    );
    throw new Error(
      `expected the call to wait, but it was answered within ${String(ms)}ms: ${got}`,
    );
  }
  return { answer };
};

/** Send a call and prove the gateway leaves its connection waiting. */
export const sendAndWait = (
  route: Route,
  call: AgentCall,
  ms = 300,
): Promise<Waiting> => expectWaits(send(route, call), ms);

/**
 * Send a call by its address, as an agent that goes away while the call
 * waits. Returns the hanging up: the connection is closed with no answer
 * read.
 */
export const sendToHangUp = (route: Route, call: AgentCall): (() => void) => {
  const gone = new AbortController();
  void request(`${route.gw.origin}/r/${route.authority}${call.path}`, {
    method: call.method ?? "POST",
    headers: { ...call.headers, authorization: `Bearer ${route.token}` },
    body: call.body,
    signal: gone.signal,
  }).catch(() => undefined);
  return () => {
    gone.abort();
  };
};

/**
 * Take all the room an organization has for kept calls, as an agent
 * of it can: distinct calls are kept and cancelled, largest first, until
 * not even the smallest fits. A cancel gives no room back, and keeps the
 * session under its cap of waiting calls. The call of each size that no
 * longer fits is held on its connection instead, and is denied to end it.
 * Returns how many calls were kept.
 *
 * The store has a room of its own for all organizations, counted for about
 * an hour. One that earlier runs filled keeps not even the first call here,
 * and this says so: see the README for the store the suite wants.
 */
export const takeAllRoom = async (
  route: Route,
  actor: Actor,
  session: SessionName,
): Promise<number> => {
  const of = { vault: session.workspaceId, session: session.sessionId };
  let kept = 0;
  let made = 0;
  for (const bytes of [1024 * 1024, 128 * 1024, 16 * 1024, 1]) {
    for (let fits = true; fits; ) {
      if (made > 400) throw new Error("the room never ran out");
      const answer = send(route, {
        method: "POST",
        path: `/v1/room/${String(made++)}`,
        headers: { "content-type": "text/plain" },
        body: "r".repeat(bytes),
      });
      let res: HttpResponse | undefined;
      void answer.then(
        (got) => (res = got),
        () => undefined,
      );
      // Either it is answered (kept), or its card shows it held.
      let held: DoorRow | undefined;
      while (res === undefined && held === undefined) {
        held = (await waitingFor(route.gw.origin, actor)).find(
          (row) => !row.kept,
        );
        if (held === undefined) await new Promise((r) => setTimeout(r, 20));
      }
      if (held === undefined) {
        const { approvalId } = expectPending(await answer, of);
        const gone = await doorCancel(route.gw.origin, approvalId, {
          ...session,
        });
        expect(gone.body, gone.text).toEqual({ cancelled: "now" });
        kept++;
      } else {
        await decide(route.gw.origin, held.id, actor, "deny");
        expect((await answer).status).toBe(403);
        if (kept === 0) {
          throw new Error(
            "a new organization's first call was not kept: the store's own room is full (README, step 2)",
          );
        }
        fits = false;
      }
    }
  }
  return kept;
};

/** What `approval_pending` tells the agent. */
export interface Pending {
  readonly approvalId: string;
  readonly url: string;
  readonly expiresAt: Date;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RFC_3339 =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/** How long a kept call can be approved. */
export const KEEP_MS = 15 * 60 * 1_000;

/** The approve page of a session, as the gateway links it. */
export const approvePage = (vault: string, session: string): string =>
  `${GATEWAY_APP_URL}/approve/${vault}/${session}`;

const fieldsOf = (res: HttpResponse): Readonly<Record<string, unknown>> => {
  const body = res.json();
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new Error(`not a JSON object: ${res.body}`);
  }
  return Object.fromEntries(Object.entries(body));
};

/** The `approval_pending` answer, whole, less what its words say. */
const pendingShape = (
  res: HttpResponse,
  of: { vault: string; session: string },
): Pending & { readonly message: string } => {
  expect(res.status, res.body).toBe(403);
  expect(res.header("x-onecli-decision")).toBe("needs_approval");
  expect(res.header("x-should-retry")).toBe("false");
  expect(res.header("content-type")).toBe("application/json");
  const body = fieldsOf(res);
  expect(Object.keys(body).sort()).toEqual([
    "approval_id",
    "error",
    "expires_at",
    "message",
    "url",
  ]);
  expect(body.error).toBe("approval_pending");
  expect(res.header("x-onecli-error")).toBe("approval_pending");
  const { approval_id: approvalId, url, expires_at: expiresAt, message } = body;
  if (
    typeof approvalId !== "string" ||
    typeof url !== "string" ||
    typeof expiresAt !== "string" ||
    typeof message !== "string"
  ) {
    throw new Error(
      `approval_pending with a field that is not text: ${res.body}`,
    );
  }
  expect(approvalId).toMatch(UUID);
  expect(res.header("x-onecli-approval-id")).toBe(approvalId);
  expect(url).toBe(approvePage(of.vault, of.session));
  expect(expiresAt).toMatch(RFC_3339);
  return { approvalId, url, expiresAt: new Date(expiresAt), message };
};

/**
 * The answer is `403 approval_pending`, whole, for a call of `session` on
 * `vault`. Returns what it names.
 */
export const expectPending = (
  res: HttpResponse,
  of: { vault: string; session: string },
): Pending => {
  const { message, ...pending } = pendingShape(res, of);
  // The words name the link and the command that waits for the answer.
  expect(message).toContain(pending.url);
  expect(message).toContain(`onecli approvals wait ${pending.approvalId}`);
  return pending;
};

/**
 * The answer is `403 approval_pending` for a call a person approved and
 * the gateway is still sending: the words say so and no longer send the
 * agent to the approve page, which the `url` field still names.
 */
export const expectBeingSent = (
  res: HttpResponse,
  of: { vault: string; session: string },
): Pending => {
  const { message, ...pending } = pendingShape(res, of);
  expect(message.startsWith("Your person approved this call")).toBe(true);
  expect(message.endsWith(pending.url)).toBe(false);
  return pending;
};

/**
 * An answer the gateway wrote itself names its code in `X-OneCLI-Error`,
 * the same word as the body's `error`. Returns the code.
 */
export const expectNamesItsError = (res: HttpResponse): string => {
  const code = fieldsOf(res).error;
  if (typeof code !== "string") {
    throw new Error(`an answer with no error code: ${res.body}`);
  }
  expect(res.header("x-onecli-error")).toBe(code);
  return code;
};

/** The headers the gateway reads for itself and never sends on. */
export const expectNoGatewayHeaders = (sent: {
  readonly headers: Readonly<Record<string, string>>;
}): void => {
  expect(
    Object.keys(sent.headers).filter((name) => name.startsWith("x-onecli-")),
  ).toEqual([]);
};

// ── The API's side: the gateway's internal doors ───────────────────────

/** An answer of a door: its status, and its body read as JSON when it is. */
export interface DoorAnswer {
  readonly status: number;
  readonly text: string;
  readonly body: unknown;
}

const doorAnswer = async (res: Response): Promise<DoorAnswer> => {
  const text = await res.text();
  let body: unknown = null;
  try {
    body = JSON.parse(text);
  } catch {
    // An answer with no body, or one that is not JSON, reads as null.
  }
  return { status: res.status, text, body };
};

const query = (names: Readonly<Record<string, string>>): string =>
  new URLSearchParams(names).toString();

/** A person the API names at a door. */
export interface Actor {
  readonly workspaceId: string;
  readonly userId: string;
}

/** A session the API names at a door. */
export interface SessionName {
  readonly workspaceId: string;
  readonly sessionId: string;
}

/** A waiting call as a door lists it: the fields kept calls add. */
export interface DoorRow {
  readonly id: string;
  readonly kept: boolean;
  readonly state: "waiting" | "sending";
  readonly sendFailure: null | "unreachable";
}

const rowsOf = (answer: DoorAnswer): DoorRow[] => {
  expect(answer.status, answer.text).toBe(200);
  const { body } = answer;
  if (
    typeof body !== "object" ||
    body === null ||
    !("requests" in body) ||
    !Array.isArray(body.requests)
  ) {
    throw new Error(`not a list of waiting calls: ${answer.text}`);
  }
  return body.requests.map((row: unknown): DoorRow => {
    if (
      typeof row !== "object" ||
      row === null ||
      !("id" in row) ||
      typeof row.id !== "string" ||
      !("kept" in row) ||
      typeof row.kept !== "boolean" ||
      !("state" in row) ||
      (row.state !== "waiting" && row.state !== "sending") ||
      !("sendFailure" in row) ||
      (row.sendFailure !== null && row.sendFailure !== "unreachable")
    ) {
      throw new Error(
        `a row without kept, state or sendFailure: ${answer.text}`,
      );
    }
    return {
      id: row.id,
      kept: row.kept,
      state: row.state,
      sendFailure: row.sendFailure,
    };
  });
};

/** `GET /internal/approvals/pending`, as sent. */
export const doorPending = async (
  origin: string,
  actor: Actor,
): Promise<DoorAnswer> =>
  doorAnswer(
    await fetch(`${origin}/internal/approvals/pending?${query({ ...actor })}`, {
      headers: SECRET_HEADER,
    }),
  );

/** What waits in a vault, as a person of it reads it. */
export const waitingFor = async (
  origin: string,
  actor: Actor,
): Promise<DoorRow[]> => rowsOf(await doorPending(origin, actor));

/** What a waiting call's row says of its command. */
interface CommandRow {
  readonly id: string;
  readonly command: string | null;
  readonly commandOnly: boolean;
}

const commandRows = async (
  origin: string,
  actor: Actor,
): Promise<CommandRow[]> => {
  const { body } = await doorPending(origin, actor);
  if (!isRecord(body) || !Array.isArray(body.requests)) {
    throw new Error("not a list of waiting calls");
  }
  return body.requests.map((row: unknown): CommandRow => {
    if (
      !isRecord(row) ||
      typeof row.id !== "string" ||
      (row.command !== null && typeof row.command !== "string") ||
      typeof row.commandOnly !== "boolean"
    ) {
      throw new Error(
        `a row without an id, a command or commandOnly: ${JSON.stringify(row)}`,
      );
    }
    return { id: row.id, command: row.command, commandOnly: row.commandOnly };
  });
};

/**
 * The command line each waiting call of a vault shows, by the call's id:
 * `null` for a call that belongs to no command.
 */
export const commandsWaiting = async (
  origin: string,
  actor: Actor,
): Promise<Record<string, string | null>> =>
  Object.fromEntries(
    (await commandRows(origin, actor)).map((row) => [row.id, row.command]),
  );

/**
 * The ids of a vault's waiting calls that the gateway did not keep and
 * stopped all the same: only their command can be approved.
 */
export const stoppedForCommand = async (
  origin: string,
  actor: Actor,
): Promise<string[]> =>
  (await commandRows(origin, actor))
    .filter((row) => row.commandOnly)
    .map((row) => row.id);

/** A run's id, as `onecli exec` makes one for each run. */
export const runId = (n: number): string =>
  `run-number-${String(n).padStart(8, "0")}`;

/** A command line as `onecli exec` writes it in a name or a header. */
export const encodedCommand = (command: string): string =>
  Buffer.from(command).toString("base64url");

/** The two words of a proxy user name that say a run of a command. */
export const runWords = (run: string, command: string): string =>
  `run-${run}.cmd-${encodedCommand(command)}`;

/** `GET /internal/approvals/session`, as sent. */
export const doorSession = async (
  origin: string,
  names: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>> = SECRET_HEADER,
): Promise<DoorAnswer> =>
  doorAnswer(
    await fetch(`${origin}/internal/approvals/session?${query(names)}`, {
      headers,
    }),
  );

/** What waits for one session. */
export const waitingOf = async (
  origin: string,
  session: SessionName,
): Promise<DoorRow[]> => rowsOf(await doorSession(origin, { ...session }));

/**
 * `POST /internal/approvals/{id}/decision`, in a person's name.
 * `approve_command` approves the whole command the call belongs to.
 */
export const decide = async (
  origin: string,
  approvalId: string,
  actor: Actor,
  decision: "approve" | "deny" | "approve_command",
): Promise<DoorAnswer> =>
  doorAnswer(
    await fetch(`${origin}/internal/approvals/${approvalId}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json", ...SECRET_HEADER },
      body: JSON.stringify({ ...actor, decision }),
    }),
  );

/** `GET /internal/approvals/{id}/outcome`, as sent. */
export const doorOutcome = async (
  origin: string,
  approvalId: string,
  names: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>> = SECRET_HEADER,
): Promise<DoorAnswer> =>
  doorAnswer(
    await fetch(
      `${origin}/internal/approvals/${approvalId}/outcome?${query(names)}`,
      { headers },
    ),
  );

/** `DELETE /internal/approvals/{id}`, as sent. */
export const doorCancel = async (
  origin: string,
  approvalId: string,
  names: Readonly<Record<string, string>>,
  headers: Readonly<Record<string, string>> = SECRET_HEADER,
): Promise<DoorAnswer> =>
  doorAnswer(
    await fetch(`${origin}/internal/approvals/${approvalId}?${query(names)}`, {
      method: "DELETE",
      headers,
    }),
  );

const OUTCOME_STATES = [
  "waiting",
  "sending",
  "answered",
  "denied",
  "expired",
  "cancelled",
  "unknown",
  "command_approved",
] as const;
export type OutcomeState = (typeof OUTCOME_STATES)[number];

/** The answer a kept call got, as the outcome door gives it. */
export interface KeptAnswer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly bodyEncoding: "utf8" | "base64";
  readonly bodyKept: boolean;
}

/** One kept call with its outcome, as the outcome door gives it: what the
 * API answers, without `approveUrl`. */
export interface Outcome {
  readonly id: string;
  readonly state: OutcomeState;
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly answer: KeptAnswer | null;
  /** The same call sent again gets this answer, until `expiresAt` or until
   * its session drops it: an answered read. */
  readonly readAgain: boolean;
}

const ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** The text field `key` of `from`. Fails on anything else. */
const textOf = (from: Record<string, unknown>, key: string): string => {
  const value = from[key];
  if (typeof value !== "string") {
    throw new Error(`${key} is not text: ${JSON.stringify(value)}`);
  }
  return value;
};

/** The flag `key` of `from`. Fails on anything else. */
const flagOf = (from: Record<string, unknown>, key: string): boolean => {
  const value = from[key];
  if (typeof value !== "boolean") {
    throw new Error(`${key} is not a flag: ${JSON.stringify(value)}`);
  }
  return value;
};

/** The answer of an answered call, each field checked for its type. */
const answerOf = (value: unknown): KeptAnswer => {
  if (!isRecord(value)) {
    throw new Error(`not an answer: ${JSON.stringify(value)}`);
  }
  expect(Object.keys(value).sort()).toEqual([
    "body",
    "bodyEncoding",
    "bodyKept",
    "headers",
    "status",
  ]);
  const { status, headers, bodyEncoding, bodyKept } = value;
  if (typeof status !== "number" || typeof bodyKept !== "boolean") {
    throw new Error(`not an answer: ${JSON.stringify(value)}`);
  }
  if (bodyEncoding !== "utf8" && bodyEncoding !== "base64") {
    throw new Error(`not a body encoding: ${JSON.stringify(bodyEncoding)}`);
  }
  if (!isRecord(headers)) {
    throw new Error(`not headers: ${JSON.stringify(headers)}`);
  }
  return {
    status,
    headers: Object.fromEntries(
      Object.keys(headers).map((name) => [name, textOf(headers, name)]),
    ),
    body: textOf(value, "body"),
    bodyEncoding,
    bodyKept,
  };
};

/**
 * One call's outcome, read for its session, waiting up to `wait` seconds
 * while it has none. Fails unless the door answers 200 with exactly the
 * fields an outcome has, each of its type.
 */
export const outcomeOf = async (
  origin: string,
  approvalId: string,
  session: SessionName,
  wait = 0,
): Promise<Outcome> => {
  const answer = await doorOutcome(origin, approvalId, {
    ...session,
    wait: String(wait),
  });
  expect(answer.status, answer.text).toBe(200);
  const { body } = answer;
  if (!isRecord(body)) {
    throw new Error(`not an outcome: ${answer.text}`);
  }
  expect(Object.keys(body).sort()).toEqual([
    "answer",
    "createdAt",
    "expiresAt",
    "host",
    "id",
    "method",
    "path",
    "readAgain",
    "state",
  ]);
  const state = OUTCOME_STATES.find((known) => known === body.state);
  if (state === undefined) {
    throw new Error(`not a state: ${JSON.stringify(body.state)}`);
  }
  // An answer only in `answered`.
  if (state !== "answered") {
    expect(body.answer).toBeNull();
  }
  const outcome: Outcome = {
    id: textOf(body, "id"),
    state,
    method: textOf(body, "method"),
    host: textOf(body, "host"),
    path: textOf(body, "path"),
    createdAt: textOf(body, "createdAt"),
    expiresAt: textOf(body, "expiresAt"),
    answer: state === "answered" ? answerOf(body.answer) : null,
    readAgain: flagOf(body, "readAgain"),
  };
  // Only an answer is ever read again.
  if (state !== "answered") {
    expect(outcome.readAgain).toBe(false);
  }
  expect(outcome.id).toBe(approvalId);
  expect(outcome.createdAt).toMatch(ISO_8601);
  expect(outcome.expiresAt).toMatch(ISO_8601);
  return outcome;
};

/** The door's refusal body, as `failure(status, CODE, message)` writes it. */
export const expectDoorFailure = (
  answer: DoorAnswer,
  status: number,
  code: string,
  what?: string,
): void => {
  expect(answer.status, what ?? answer.text).toBe(status);
  expect(answer.body, what).toMatchObject({ error: { code, details: [] } });
};

/** The request-log rows of one approval. The writer is asynchronous. */
export const logRows = (cx: Cx, approvalId: string) =>
  cx.db.prisma.requestLog.findMany({
    where: { extraData: { path: ["approval_id"], equals: approvalId } },
  });

/**
 * The one request-log row of an approval once it says `decision`, with
 * what it carries beside the columns.
 *
 * The instance that kept a call opens its row and the one that settled it
 * closes it, each through a queue of its own. A close that is written
 * first waits for its row, so this waits longer than one idle window of
 * the writer (5 seconds).
 */
export const logRow = (cx: Cx, approvalId: string, decision: string) =>
  vi.waitFor(
    async () => {
      const rows = await logRows(cx, approvalId);
      expect(rows).toHaveLength(1);
      const [row] = rows;
      const extra = row?.extraData;
      if (
        row === undefined ||
        extra === null ||
        extra === undefined ||
        typeof extra !== "object" ||
        Array.isArray(extra)
      ) {
        throw new Error(`no request log for ${approvalId}`);
      }
      expect(extra.decision).toBe(decision);
      return { id: row.id, status: row.status, extra };
    },
    { timeout: 15_000, interval: 100 },
  );
