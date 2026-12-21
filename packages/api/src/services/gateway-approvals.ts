import { z } from "zod";
import {
  INTERNAL_SECRET_HEADER,
  INTERNAL_SECRET_MIN_LENGTH,
  gatewayDoor,
  type GatewayDoor,
} from "../lib/gateway-door";
import { ServiceError } from "./errors";

/**
 * The control plane's client for the GATEWAY's held approvals: reads a
 * vault's held requests and decides them in the name of a person.
 *
 * Every call goes through the gateway's door for the api
 * (`/internal/approvals/...`). The api proves itself with
 * `GATEWAY_INTERNAL_SECRET` and names the vault and the person. No key of
 * that person is made, read or sent. The gateway checks on its own side,
 * on every call, that the person may act on the vault now, and records a
 * decision in their name.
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
  | { outcome: "not_found" };

interface Call {
  method: "GET" | "POST";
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

export const decideApprovalAtGateway = async (
  input: ApprovalActor & {
    approvalId: string;
    decision: "approve" | "deny";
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
  if (!response.ok) {
    throw new Error(`gateway decision answered HTTP ${response.status}`);
  }
  return { outcome: "decided" };
};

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
  app: z.string().nullish().catch(undefined),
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

/**
 * The vault's held approvals RIGHT NOW (the door has no idle long-poll).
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
  const { requests } = pendingResponse.parse(await response.json());
  return requests.flatMap((raw) => {
    const row = pendingRow.safeParse(raw);
    return row.success ? [row.data] : [];
  });
};
