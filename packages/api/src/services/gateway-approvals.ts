import { z } from "zod";
import {
  INTERNAL_SECRET_HEADER,
  INTERNAL_SECRET_MIN_LENGTH,
  gatewayDoor,
  type GatewayDoor,
} from "../lib/gateway-door";
import { ServiceError } from "./errors";

/**
 * The control plane's client for the calls the GATEWAY keeps or holds for
 * a person's answer. In the name of a person it reads a vault's waiting
 * calls and decides them. In the name of an agent session it reads that
 * session's own calls, the outcome of one, and cancels one.
 *
 * Every call goes through the gateway's door for the api
 * (`/internal/approvals/...`). The api proves itself with
 * `GATEWAY_INTERNAL_SECRET` and names the vault with the person or the
 * session. No key or token of either is made, read or sent. The gateway
 * checks on its own side, on every call, that the person may act on the
 * vault now, or that the session is live in it, and records a decision in
 * the person's name.
 *
 * The door is the only way. Where it is not set up (no address the secret
 * may go to, or no usable secret) a call is refused as unavailable, with
 * the settings that open it.
 */

const CALL_TIMEOUT_MS = 10_000;

/** Whose name a call is made in, and on which vault. */
export interface ApprovalActor {
  workspaceId: string;
  userId: string;
}

/** What a call answers where the door is not set up. Names no value. */
export const NO_GATEWAY_DOOR_MESSAGE =
  "Approvals cannot reach the gateway on this install. Set " +
  "GATEWAY_INTERNAL_URL to the gateway's internal address, and " +
  `GATEWAY_INTERNAL_SECRET to the same value of ${String(INTERNAL_SECRET_MIN_LENGTH)} characters or more ` +
  "on the api and the gateway.";

/**
 * The door, or a refusal (`UNAVAILABLE`) where it is not set up. Call it
 * before anything is changed, and outside any `catch` that would turn the
 * refusal into "the gateway did not answer": that is another failure, and
 * trying again does not mend this one.
 */
export const requireGatewayDoor = (): GatewayDoor => {
  const door = gatewayDoor();
  if (!door) throw new ServiceError("UNAVAILABLE", NO_GATEWAY_DOOR_MESSAGE);
  return door;
};

export type GatewayDecisionResult =
  | { outcome: "decided" }
  /** 410: someone else (or the timeout) got there first. Treated as settled,
   * the same way the web client does. */
  | { outcome: "already_settled" }
  /** 403: the gateway refused the caller. This person may not act on this
   * vault now. */
  | { outcome: "unauthorized" }
  | { outcome: "not_found" }
  /** 409 `no_command`: the call carries no command, so `approve_command`
   * decided nothing. */
  | { outcome: "no_command" }
  /** 409 `command_only`: the gateway could not keep the call, so it has
   * nothing to send and `approve` decided nothing. */
  | { outcome: "command_only" };

/** Which agent session a call is made for, and on which vault. */
export interface ApprovalSession {
  workspaceId: string;
  sessionId: string;
}

interface Call {
  method: "GET" | "POST" | "DELETE";
  body?: Record<string, string>;
  signal?: AbortSignal;
}

/** One call through the door. */
const ask = async (path: string, call: Call): Promise<Response> => {
  const door = requireGatewayDoor();
  return fetch(`${door.origin}${path}`, {
    method: call.method,
    headers: {
      [INTERNAL_SECRET_HEADER]: door.secret,
      ...(call.body ? { "content-type": "application/json" } : {}),
    },
    ...(call.body ? { body: JSON.stringify(call.body) } : {}),
    // Never followed: `fetch` would carry the secret's header to wherever
    // the answer points.
    redirect: "manual",
    signal: call.signal ?? AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
};

/** What a decision door answers when it decided nothing. */
const decisionRefusal = z.object({ error: z.string() });

export const decideApprovalAtGateway = async (
  input: ApprovalActor & {
    approvalId: string;
    decision: "approve" | "deny" | "approve_command";
  },
): Promise<GatewayDecisionResult> => {
  const id = encodeURIComponent(input.approvalId);
  const response = await ask(`/internal/approvals/${id}/decision`, {
    method: "POST",
    body: {
      workspaceId: input.workspaceId,
      userId: input.userId,
      decision: input.decision,
    },
  });

  if (response.status === 410) return { outcome: "already_settled" };
  // A 401 is the door itself refusing the api (another secret): that is a
  // failure below, never an answer about the person.
  if (response.status === 403) return { outcome: "unauthorized" };
  if (response.status === 404) return { outcome: "not_found" };
  if (response.status === 409) {
    const refusal = decisionRefusal.safeParse(
      await response.json().catch(() => null),
    );
    if (refusal.success) {
      const { error } = refusal.data;
      if (error === "no_command" || error === "command_only") {
        return { outcome: error };
      }
    }
  }
  if (!response.ok) {
    throw new Error(`gateway decision answered HTTP ${response.status}`);
  }
  return { outcome: "decided" };
};

/** The longest command line a waiting call carries. */
export const COMMAND_MAX = 512;

/** How a call that still waits stands. */
export const PENDING_STATES = ["waiting", "sending"] as const;
/** Why the last approval of a kept call sent nothing. */
export const SEND_FAILURES = ["unreachable"] as const;

/** A value per column of a record row, aligned with its columns. Null: the
 *  row has none there. */
const cells = z.array(z.string().nullable()).optional().catch(undefined);

/** The fields of a held approval the control plane reads. Everything else
 * the gateway sends is ignored; a malformed row is dropped, never fatal. */
const pendingRow = z.object({
  id: z.string(),
  /** The vault the gateway holds it for. */
  workspaceId: z.string().optional().catch(undefined),
  /** RFC 3339, as the gateway writes them. */
  createdAt: z.string().optional().catch(undefined),
  expiresAt: z.string().optional().catch(undefined),
  method: z.string().optional().catch(undefined),
  host: z.string().optional().catch(undefined),
  path: z.string().optional().catch(undefined),
  /** true: the gateway stored the call and sends it itself on approval.
   * false: the agent's open connection waits for the answer. */
  kept: z.boolean().catch(false),
  /** `sending`: approved and on its way, so no longer answerable. */
  state: z.enum(PENDING_STATES).catch("waiting"),
  /** `unreachable`: the last approval could not reach the service and
   * nothing was sent. The call waits again. */
  sendFailure: z.enum(SEND_FAILURES).nullable().catch(null),
  app: z.string().nullish().catch(undefined),
  /** The command line of the `onecli exec` run the call came from, as the
   * gateway cleaned it. Text an agent wrote: shown to the person who
   * answers, never logged or audited. Null: the call carries none. */
  command: z.string().min(1).max(COMMAND_MAX).nullish().catch(undefined),
  /** true: the gateway could not keep the call and nothing waits for it,
   * so it has nothing to send. Only the call's command can be approved. */
  commandOnly: z.boolean().catch(false),
  /** true: the call has a command and only reads, as the gateway judged
   * it (not by its method alone: a Git fetch is a POST that reads, and
   * some GETs act). Approving its command then covers reads only. */
  commandReadsOnly: z.boolean().catch(false),
  /** Logical (generation-stable) id of the WORKSPACE rule that held it;
   * null for an organization rule (never named to every member) or when no
   * rule matched (the Default Rule held it). */
  ruleId: z.string().nullish().catch(undefined),
  /** The app service's catalog tool the request hit, when a permission row
   * that asks for it is what held the request: what Always allow flips. */
  alwaysAllowTool: z
    .object({ serviceId: z.string(), toolId: z.string() })
    .nullish()
    .catch(undefined),
  session: z
    .object({ id: z.string(), name: z.string().catch("") })
    .partial()
    .nullish(),
  summary: z
    .object({
      action: z.string().optional(),
      details: z
        .array(z.object({ label: z.string(), value: z.string() }))
        .optional()
        .catch(undefined),
      /** A change to records, record by record (`summary::bulk`). */
      bulk: z
        .object({
          kind: z.enum(["update", "create", "delete"]).catch("update"),
          objectLabel: z.string(),
          fields: z.array(z.object({ label: z.string() })),
          rows: z.array(
            z.object({
              id: z.string().catch(""),
              name: z.string().optional().catch(undefined),
              new: cells,
              old: cells,
              context: cells,
            }),
          ),
          oldValuesRead: z.boolean().catch(false),
          hiddenFields: z.array(z.string()).optional().catch(undefined),
          context: z
            .array(z.object({ label: z.string() }))
            .optional()
            .catch(undefined),
        })
        .nullish()
        .catch(undefined),
    })
    .nullish()
    .catch(undefined),
});
export type GatewayPendingApproval = z.infer<typeof pendingRow>;

const pendingResponse = z.object({
  requests: z.array(z.unknown()),
});

/** The gateway refused the named person on the named vault. */
export class GatewayRefusedPersonError extends Error {
  constructor() {
    super("gateway refused the person for this vault");
    this.name = "GatewayRefusedPersonError";
  }
}

/** The rows of a list answer. A malformed row is dropped, never fatal. */
const rowsOf = async (
  response: Response,
): Promise<GatewayPendingApproval[]> => {
  const { requests } = pendingResponse.parse(await response.json());
  return requests.flatMap((raw) => {
    const row = pendingRow.safeParse(raw);
    if (!row.success) return [];
    // Only a call with a command can be one whose command alone is approved,
    // or one whose command's approval covers reads only.
    const commandOnly = row.data.commandOnly && row.data.command != null;
    const commandReadsOnly =
      row.data.commandReadsOnly && row.data.command != null;
    return [{ ...row.data, commandOnly, commandReadsOnly }];
  });
};

/**
 * The vault's waiting calls RIGHT NOW (the door has no idle long-poll).
 * A person the gateway refuses is `GatewayRefusedPersonError`.
 */
export const listPendingApprovalsAtGateway = async (
  input: ApprovalActor & { signal?: AbortSignal },
): Promise<GatewayPendingApproval[]> => {
  const query = new URLSearchParams({
    workspaceId: input.workspaceId,
    userId: input.userId,
  });
  const response = await ask(
    `/internal/approvals/pending?${query.toString()}`,
    { method: "GET", ...(input.signal ? { signal: input.signal } : {}) },
  );
  // The gateway's own check of the named person on the named vault.
  if (response.status === 403) throw new GatewayRefusedPersonError();
  if (!response.ok) {
    throw new Error(`gateway pending list answered HTTP ${response.status}`);
  }
  return rowsOf(response);
};

/** The gateway found the named session not live in the named vault. */
export class GatewayRefusedSessionError extends Error {
  constructor() {
    super("gateway refused the session for this vault");
    this.name = "GatewayRefusedSessionError";
  }
}

const sessionQuery = (session: ApprovalSession): string =>
  new URLSearchParams({
    workspaceId: session.workspaceId,
    sessionId: session.sessionId,
  }).toString();

/**
 * One session's waiting calls RIGHT NOW, asked in the session's own name:
 * no person is needed, so a session a machine started reads its own too.
 * A session the gateway refuses is `GatewayRefusedSessionError`.
 */
export const listSessionApprovalsAtGateway = async (
  session: ApprovalSession,
): Promise<GatewayPendingApproval[]> => {
  const response = await ask(
    `/internal/approvals/session?${sessionQuery(session)}`,
    { method: "GET" },
  );
  if (response.status === 403) throw new GatewayRefusedSessionError();
  if (!response.ok) {
    throw new Error(`gateway session list answered HTTP ${response.status}`);
  }
  return rowsOf(response);
};

/** Every way a call that needed a person's answer can stand. */
export const APPROVAL_OUTCOME_STATES = [
  ...PENDING_STATES,
  "answered",
  "denied",
  "expired",
  "cancelled",
  "command_approved",
  "unknown",
] as const;

/** The longest one read of an outcome is held open, in seconds. */
export const OUTCOME_WAIT_MAX_SECONDS = 30;

/**
 * One call with its outcome, as the gateway answers it. Strict where the
 * list is lenient: this is one record an agent acts on, so one that is not
 * its shape is a failure, never a guess.
 */
const outcome = z.object({
  id: z.string(),
  state: z.enum(APPROVAL_OUTCOME_STATES),
  method: z.string(),
  host: z.string(),
  path: z.string(),
  createdAt: z.string(),
  expiresAt: z.string(),
  answer: z
    .object({
      status: z.number().int(),
      headers: z.record(z.string(), z.string()),
      body: z.string(),
      bodyEncoding: z.enum(["utf8", "base64"]),
      bodyKept: z.boolean(),
    })
    .nullable(),
  /** true: a read (GET or HEAD) its service answered under 400, with the
   * body kept. The same call sent again gets this answer until `expiresAt`,
   * unless the session drops it. false for every other state and outcome. */
  readAgain: z.boolean(),
});
export type GatewayApprovalOutcome = z.infer<typeof outcome>;

/**
 * One call of the session with its outcome, held open up to `waitSeconds`
 * while it still waits or is being sent. `null`: the gateway has no such
 * call for this session (never was, another session's, or its record ran
 * out).
 */
export const readApprovalOutcomeAtGateway = async (
  input: ApprovalSession & { approvalId: string; waitSeconds: number },
): Promise<GatewayApprovalOutcome | null> => {
  const id = encodeURIComponent(input.approvalId);
  const wait = String(input.waitSeconds);
  const response = await ask(
    `/internal/approvals/${id}/outcome?${sessionQuery(input)}&wait=${wait}`,
    {
      method: "GET",
      // The gateway holds the call open for the wait: the limit covers it.
      signal: AbortSignal.timeout(input.waitSeconds * 1000 + CALL_TIMEOUT_MS),
    },
  );
  if (response.status === 404) return null;
  if (response.status === 403) throw new GatewayRefusedSessionError();
  if (!response.ok) {
    throw new Error(`gateway outcome answered HTTP ${response.status}`);
  }
  return outcome.parse(await response.json());
};

const cancelAnswer = z.object({
  cancelled: z.enum(["now", "already", "dropped"]),
});

export type GatewayCancelResult =
  /** This call cancelled it. */
  | "now"
  /** It was cancelled or dropped before: this call changed nothing. */
  | "already"
  /** It was an answered read that is read again, and its kept answer was
   * dropped: the same call sent again is a new call. */
  | "dropped"
  | "not_found"
  /** 409: it is being sent, or it settled another way. */
  | "settled";

/**
 * Cancels one waiting kept call of the session, so nothing is sent, or
 * drops the kept answer of a read that is read again. An answer that does
 * not say which of these this call did is a failure.
 */
export const cancelApprovalAtGateway = async (
  input: ApprovalSession & { approvalId: string },
): Promise<GatewayCancelResult> => {
  const id = encodeURIComponent(input.approvalId);
  const response = await ask(
    `/internal/approvals/${id}?${sessionQuery(input)}`,
    { method: "DELETE" },
  );
  // 405: the id is a word of the gateway's own paths (`pending`, `session`),
  // where it answers other methods only. No call has such an id.
  if (response.status === 404 || response.status === 405) return "not_found";
  if (response.status === 409) return "settled";
  if (response.status === 403) throw new GatewayRefusedSessionError();
  if (!response.ok) {
    throw new Error(`gateway cancel answered HTTP ${response.status}`);
  }
  return cancelAnswer.parse(await response.json()).cancelled;
};
