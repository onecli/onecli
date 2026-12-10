// ── Policy shapes: the first-match engine's rule / request / decision types ──
// The surviving new-model shapes for the v2 evaluator, plus `OldCondition` (the
// body-condition shape, unchanged across models — still read by the endpoint
// matcher and app-catalog) and the shared enums.

export type RateWindow = "minute" | "hour" | "day";
export type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface OldCondition {
  target: string;
  operator: string;
  value: string;
  key?: string;
}

/** The request context the evaluator decides against. */
export interface PolicyRequest {
  host: string;
  path: string;
  method: string;
  /** Request body, for `body contains` conditions (cloud only). */
  body?: string;
  /**
   * The session's resolved principal set (step 6): the people it acts for
   * and what they belong to in the directory.
   * A directory-identity rule matches iff its principal is in the matching set.
   * Optional/empty for a session with no person → only profile/"any" rules match.
   */
  userIds?: string[];
  groupIds?: string[];
  /** A credential was injected for this host — the deny-default precondition. */
  hasInjections: boolean;
  /** Host is a known LLM provider — bypasses deny-default. */
  isLlmHost: boolean;
  /**
   * The app connection that won injection for this request; absent when no
   * connection serves it (uncredentialed, secret-served, vault, or the
   * gateway's non-serving wipe). A resolved `connection` target matches only
   * against this id. Mirrors `PolicyRequest.winning_connection_id` (types.rs).
   */
  winningConnectionId?: string;
  /**
   * The profile of the session's vault. A profile identity matches only this
   * id. A session whose vault has no profile has no access and is refused
   * before any rule is read. Mirrors `PolicyRequest.profile_id` (types.rs).
   */
  profileId?: string;
  /**
   * The secrets this request carries (after path match and secret
   * disambiguation). A service permission rule's secret target matches only
   * these. Absent = none. Mirrors `PolicyRequest.injected_secret_ids`.
   */
  injectedSecretIds?: string[];
}

/**
 * The normalized decision produced by BOTH the oracle (old strictest-wins) and
 * the new first-match evaluator; the golden corpus asserts they agree. Old
 * actions collapse: Block→block, ManualApproval→allow+requireApproval,
 * RateLimit→allow+rateLimit, Allow→allow, BlockedByDefault→block+byDefault.
 */
export interface Decision {
  action: "allow" | "block";
  requireApproval?: boolean;
  rateLimit?: number;
  rateLimitWindow?: RateWindow;
  /** Blocked by deny-default (vs an explicit block rule). */
  byDefault?: boolean;
}

/**
 * The ATTRIBUTED result of an evaluation — which rule (or default) decided.
 * `evaluateNew` collapses this to a `Decision`; the reflections keep it
 * to name the deciding rule. Mirrors the gateway's `Outcome` (evaluate.rs).
 */
export type PolicyOutcome =
  /** An explicit rule decided (its action/modifiers are the verdict). */
  | { kind: "rule"; rule: NewRule }
  /** A Default Rule's Block decided — org-first when both levels block. */
  | {
      kind: "denyDefault";
      level: "organization" | "workspace";
      rule: NewRule | null;
    }
  /** Nothing matched and no default blocks. `managed` = the deny-default carve
   * was armed (credential-managed, non-LLM) but every default allows; false =
   * the request is unmanaged (or an LLM host), so deny-defaults were disarmed. */
  | { kind: "allow"; managed: boolean };

// Internal new-model shapes for the evaluator. A rule names a vault profile,
// a directory principal, or nobody (every session). The directory kinds (user/group, step 6)
// are matched against the request's resolved principal set — they arrive
// on direct `PolicyRuleV2` rows, not from translation. Step 5's backfill maps
// translated rules to real `PolicyRuleV2` rows using the API's stricter enums in
// validations/policy; here the looser `method: string | null` carries an old
// row's method verbatim so the matcher stays byte-faithful.
export type NewIdentity =
  | { type: "user"; id: string }
  | { type: "group"; id: string }
  /** A vault's access profile: every session of the vault. */
  | { type: "profile"; id: string }
  /** A row with no principal. Never matches. */
  | { type: "unresolved" };

/** Where a rule came from. `app_permission`, `blocklist` and `equipment` were
 * written by a bridge that is gone, and nothing writes them now. `equipment`
 * rows are still read: they are injection-only allow rules on a connection
 * or a secret, left by the per-agent assignments before 3.0 and pointed at
 * their vault's profile by the upgrade to 3.0, so each still selects its
 * credential. They are live data and stay with their readers. */
export type RuleSource =
  | "custom"
  | "app_permission"
  | "blocklist"
  | "default"
  | "equipment"
  // A vault's service permission rows (the per-service levels). The evaluator reads
  // them as their own layer, grouped by the service each governs.
  | "permission";

// A `connection` target names a credential to inject — AND binds decisions to
// that specific account: a RESOLVED one (provider present, set by the gateway's
// `assemble.rs` decode / the sim-rule mapper) matches only when it is the
// request's winning injected connection AND its provider/tools fan-out hits
// (empty tools = the whole app). One that reaches the evaluator provider-less
// is UNRESOLVED (deleted/foreign connection) and never matches (fail-closed).
// A `secret` target (step 8) gates its resolved host(s) by host. Both arrive on
// v2-authored custom rules and on the `equipment` rows a database still holds
// from before 3.0 (nothing writes those now), never from the old-policy
// translators (network/app).
export type NewTarget =
  | {
      kind: "network";
      hostPattern: string;
      pathPattern: string | null;
      method: string | null;
    }
  | {
      kind: "app";
      provider: string;
      // Named tools → the exact per-tool (host, path, method) fan-out. EMPTY →
      // the WHOLE app: host-only against all the provider's catalog tool hosts
      // (permit on allow / block on block — the secret mirror). Authored as the
      // dialog's "All connections" shape.
      tools: string[];
      // Step 8: "all connections at a level" injection scope; null = no
      // injection. Injection-only (the evaluator ignores it — the level picks
      // the injection pool, never the host set).
      connectionScope: "organization" | "workspace" | null;
    }
  | {
      kind: "connection";
      connectionId: string;
      /** The connection's provider — present iff RESOLVED (fenced-map hit);
       * absent = unresolved → never matches. */
      provider?: string;
      tools: string[];
      /** Narrows a WHOLE-APP target (empty `tools`) by HTTP method, as
       * stored: `GET,HEAD` = only those, `!GET,HEAD` = every other method.
       * Absent/empty = any method; ignored when tools are named. Mirrors
       * `Target::Connection`'s `MethodFilter`. */
      method?: string | null;
    }
  // Step 8: a secret target gates its host — resolved (at the gateway, at connect)
  // to the secret's host pattern(s): a specific secret → its one host; a level
  // scope → the union of the org/workspace secrets' hosts. Permits on allow / blocks
  // on block, like `app`. Empty = unresolved (deleted) → never matches.
  //
  // `secretId` is the one secret a specific target names (absent for a level
  // scope). On a `permission` rule the target governs that service: it matches
  // only when the request carries that secret (`injectedSecretIds`).
  | { kind: "secret"; hostPatterns: string[]; secretId?: string };

/**
 * A translated new-model rule (a projected `PolicyRuleV2` + its identities +
 * targets). `priority` is assigned so per-level first-match reproduces
 * strictest-wins; empty identities = "any", but a non-default rule with empty
 * targets matches NOTHING (fail-closed). `isDefault` marks the org posture rule
 * (the deny/allow fallback) — the only target-less match-all.
 */
export interface NewRule {
  scope: "organization" | "workspace";
  priority: number;
  isDefault: boolean;
  source: RuleSource;
  name: string;
  identities: NewIdentity[];
  targets: NewTarget[];
  action: "allow" | "block";
  requireApproval: boolean;
  rateLimit: number | null;
  rateLimitWindow: RateWindow | null;
  conditions: OldCondition[] | null;
}
