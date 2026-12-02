// What the Activity screens read off a request-log row: pure functions over
// the row the API returns. Client components import this module, so it must
// never import the database or anything that does (request-log-view.test.ts
// and the web client-bundle check hold that). The service re-exports it.

import { parseLegacyDatabaseName } from "../lib/connection-display";

export interface RequestLogEntry {
  id: string;
  agentId: string;
  agentName: string | null;
  method: string;
  host: string;
  path: string;
  provider: string;
  status: number;
  latencyMs: number;
  injectionCount: number;
  extraData: unknown;
  /** The generation-stable logicalId of the v2 rule that decided this
   * request, the future filter/link key. The display name rides
   * `extra_data.matched_rule_name` (see {@link getMatchedRuleName}). */
  matchedRuleLogicalId: string | null;
  /** Display name of the user who approved/denied this request, if resolved. */
  approvedBy: string | null;
  createdAt: string;
}

const DECISION_BLOCKED = "blocked";
const DECISION_RATE_LIMITED = "rate_limited";
export const BLOCKED_BY_RULE_KEY = "blocked_by_rule";

export const isBlockedRequest = (log: RequestLogEntry): boolean => {
  const data = log.extraData as Record<string, unknown> | null;
  return data?.decision === DECISION_BLOCKED;
};

export const isRateLimitedRequest = (log: RequestLogEntry): boolean => {
  const data = log.extraData as Record<string, unknown> | null;
  return data?.decision === DECISION_RATE_LIMITED;
};

export const isOwnKey = (log: RequestLogEntry): boolean => {
  if (log.injectionCount !== 0) return false;
  const data = log.extraData as Record<string, unknown> | null;
  return !data?.decision;
};

export const isDefaultDenied = (log: RequestLogEntry): boolean => {
  const data = log.extraData as Record<string, unknown> | null;
  return data?.decision === "blocked_by_default_policy";
};

export const getBlockedByRule = (log: RequestLogEntry): string | null => {
  const data = log.extraData as Record<string, unknown> | null;
  if (typeof data?.[BLOCKED_BY_RULE_KEY] === "string") {
    return data[BLOCKED_BY_RULE_KEY];
  }
  return null;
};

export type ApprovalDecision =
  | "pending"
  | "approved"
  | "denied"
  | "timed_out"
  | "cancelled";

export const getApprovalDecision = (
  log: RequestLogEntry,
): ApprovalDecision | null => {
  const data = log.extraData as Record<string, unknown> | null;
  const decision = data?.decision;
  if (decision === "approval_pending") return "pending";
  if (decision === "approval_approved") return "approved";
  if (decision === "approval_denied") {
    return data?.approval_reason === "timed out" ? "timed_out" : "denied";
  }
  if (decision === "approval_cancelled") return "cancelled";
  return null;
};

export const isApprovalPending = (log: RequestLogEntry): boolean => {
  const data = log.extraData as Record<string, unknown> | null;
  return data?.decision === "approval_pending";
};

export const isApprovalDenied = (log: RequestLogEntry): boolean => {
  const data = log.extraData as Record<string, unknown> | null;
  return data?.decision === "approval_denied";
};

export const isApprovalApproved = (log: RequestLogEntry): boolean => {
  const data = log.extraData as Record<string, unknown> | null;
  return data?.decision === "approval_approved";
};

export const getApprovalReason = (log: RequestLogEntry): string | null => {
  const data = log.extraData as Record<string, unknown> | null;
  const reason = data?.approval_reason;
  return typeof reason === "string" ? reason : null;
};

/** The gateway-assigned approval id linking a request log to its held approval. */
export const getApprovalId = (log: RequestLogEntry): string | null => {
  const data = log.extraData as Record<string, unknown> | null;
  const id = data?.approval_id;
  return typeof id === "string" ? id : null;
};

/** The user id the gateway stamped on a resolved approval (`approved_by`). */
export const approvedByUserId = (extraData: unknown): string | null => {
  const data = extraData as Record<string, unknown> | null;
  const by = data?.approved_by;
  return typeof by === "string" ? by : null;
};

export const getConnectionLabel = (
  log: Pick<RequestLogEntry, "extraData">,
): string | null => {
  const data = log.extraData as Record<string, unknown> | null;
  const label = data?.connection_label;
  return typeof label === "string" ? label : null;
};

/** How Activity shows a database row instead of its synthetic policy request
 * (`<connection-id>.postgres.onecli.invalid` + `/sql/read`): the kind of
 * statement, the connection's name, and the statement itself. Null for HTTP
 * rows, which keep their host and path. */
export interface DatabaseRequestView {
  kind: "READ" | "WRITE" | "SCHEMA";
  connection: string | null;
  statement: string | null;
}

const SQL_KINDS: Record<string, DatabaseRequestView["kind"]> = {
  "/sql/read": "READ",
  "/sql/write": "WRITE",
  "/sql/schema": "SCHEMA",
};

/** The provider and policy zone the gateway's database front door logs its
 *  rows under (`apps::POSTGRES_PROVIDER` / `POSTGRES_POLICY_ZONE`). */
const POSTGRES_PROVIDER = "postgres";
const POSTGRES_POLICY_ZONE = ".postgres.onecli.invalid";

export const getDatabaseRequestView = (
  log: Pick<RequestLogEntry, "provider" | "host" | "path" | "extraData">,
): DatabaseRequestView | null => {
  const kind = SQL_KINDS[log.path];
  // Both, so an HTTP request an agent sends to a look-alike host
  // (`x.postgres.onecli.invalid.example.com/sql/read`, logged with its own
  // hostname as the provider) never renders as a database statement.
  if (
    !kind ||
    log.provider !== POSTGRES_PROVIDER ||
    !log.host.endsWith(POSTGRES_POLICY_ZONE)
  )
    return null;
  const label = getConnectionLabel(log);
  return {
    kind,
    // Rows logged before short names carry the generated `<db> on <host>`.
    connection: parseLegacyDatabaseName(label)?.database ?? label,
    statement: getStatement(log),
  };
};

/** The database statement a request-log row is about, as the gateway's
 * database front door recorded it: literals already replaced by `$n`
 * placeholders, so no value the agent sent is ever stored. Null for HTTP
 * rows. */
export const getStatement = (
  log: Pick<RequestLogEntry, "extraData">,
): string | null => {
  const data = log.extraData as Record<string, unknown> | null;
  const statement = data?.statement;
  return typeof statement === "string" && statement ? statement : null;
};

/** The display name of the v2 policy rule that decided this request, a
 * snapshot that survives rule deletion. Null pre-v2, for
 * legacy decisions, for plain allows, and for ORG rules redacted from a
 * non-admin viewer (the scope then still reads "organization" — see
 * {@link getMatchedRuleScope}). The typed `matched_rule_logical_id` column
 * rides the row itself. */
export const getMatchedRuleName = (log: RequestLogEntry): string | null => {
  const data = log.extraData as Record<string, unknown> | null;
  const name = data?.matched_rule_name;
  return typeof name === "string" ? name : null;
};

/** The deciding rule's level ("organization" | "workspace"), recorded beside the
 * name. Survives redaction, so the UI can still say "decided by an
 * organization rule" without the name.
 *
 * Rows written before the project→workspace rename recorded the tenancy level
 * as "project". `request_logs` is the highest-volume table, so the rename
 * migration deliberately does NOT rewrite this JSON — it normalizes here
 * instead, at the single accessor, which is what makes skipping that backfill
 * safe. Do not drop this: today both callers only test `=== "organization"`,
 * so a stale value is harmless by luck, but the first `=== "workspace"` branch
 * anyone adds would silently mis-handle every pre-rename row. */
export const getMatchedRuleScope = (log: RequestLogEntry): string | null => {
  const data = log.extraData as Record<string, unknown> | null;
  const scope = data?.matched_rule_scope;
  if (typeof scope !== "string") return null;
  return scope === "project" ? "workspace" : scope;
};
