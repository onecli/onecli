import { endpointMatches } from "./endpoint-match";
import { hostMatches } from "../../lib/path-match";
import { ruleRestricts, strictnessRank } from "./strictness";
import { appTargetMatches, providerHostMatches } from "./translate/app-catalog";
import type {
  Decision,
  NewRule,
  NewTarget,
  PolicyOutcome,
  PolicyRequest,
} from "./types";

// ── The new first-match policy engine ───────────────────────────────────────
// Two-level: per-scope first-match (org, then workspace), combined by strictest,
// with each level's Default Rule as its fallback verdict (deny wins). This is the
// engine step 4 (shadow) and step 5 (cutover) adopt; the golden corpus asserts
// evaluateNew(translatePolicy(state)) == evaluateOracle(state).
//
// Why two levels rather than one merged list: the gateway lets a WORKSPACE
// rule that names a principal shadow (loosen or tighten) a workspace rule for
// everyone, but NEVER lets a workspace rule override an org rule. A single
// merged first-match can honor at most one of "a named rule loosens the rule
// for everyone" (needs identity to beat
// strictness) and "org is un-overridable" (needs strictness to beat identity).
// Splitting org/workspace and combining by strictest honors both.

/** The `source` of a service permission rule. */
const PERMISSION_SOURCE = "permission";

const identityMatches = (rule: NewRule, request: PolicyRequest): boolean =>
  rule.identities.length === 0 ||
  rule.identities.some((i) => {
    switch (i.type) {
      case "unresolved":
        return false;
      case "profile":
        return request.profileId !== undefined && i.id === request.profileId;
      case "user":
        return (request.userIds ?? []).includes(i.id);
      case "group":
        return (request.groupIds ?? []).includes(i.id);
    }
  });

/** Mirror of the gateway's `MethodFilter`: a whole-app connection target's
 * stored `method`: empty/absent = any, `GET,HEAD` = only those,
 * `!GET,HEAD` = every other. Case-insensitive. */
export const methodAllows = (
  raw: string | null | undefined,
  method: string,
): boolean => {
  const trimmed = (raw ?? "").trim();
  const except = trimmed.startsWith("!");
  const listed = (except ? trimmed.slice(1) : trimmed)
    .split(",")
    .map((m) => m.trim().toUpperCase())
    .filter((m) => m.length > 0);
  if (listed.length === 0) return true;
  return listed.includes(method.toUpperCase()) !== except;
};

const targetMatches = (
  target: NewTarget,
  rule: NewRule,
  request: PolicyRequest,
): boolean => {
  switch (target.kind) {
    case "network":
      return (
        hostMatches(request.host, target.hostPattern) &&
        endpointMatches(request, {
          pathPattern: target.pathPattern ?? "*",
          method: target.method,
          conditions: rule.conditions,
          restricts: ruleRestricts(rule),
        })
      );
    case "app":
      // NO tools = the WHOLE app (the dialog's "All connections" and an
      // empty-tools resolved `connection` target): host-only against every
      // catalog tool host of the provider — any path/method, conditions ignored
      // — the `secret` mirror (`catalog.rs::app_target_matches`, empty-tools
      // branch). Named tools = the fan-out (honors path/method/conditions). The
      // `connectionScope` is injection-only either way (never affects matching).
      if (target.tools.length === 0) {
        return providerHostMatches(request.host, target.provider);
      }
      return appTargetMatches(
        request,
        target.provider,
        target.tools,
        rule.conditions,
        ruleRestricts(rule),
      );
    case "connection": {
      // A RESOLVED connection target (provider present) binds to the account
      // that won injection: it matches only when this request's winning
      // injected connection is exactly this one AND the provider/tools fan-out
      // hits (the same expansion as `app`; empty tools = the whole app). No
      // winner, or an UNRESOLVED provider-less target (deleted/foreign
      // connection) → never matches — fail-closed for allow AND block.
      // Mirrors evaluate.rs `Target::Connection`.
      const provider = target.provider;
      if (
        provider === undefined ||
        request.winningConnectionId === undefined ||
        request.winningConnectionId !== target.connectionId
      ) {
        return false;
      }
      if (target.tools.length === 0) {
        if (!methodAllows(target.method, request.method)) return false;
        return providerHostMatches(request.host, provider);
      }
      return appTargetMatches(
        request,
        provider,
        target.tools,
        rule.conditions,
        ruleRestricts(rule),
      );
    }
    case "secret": {
      // A secret gates its host (step 8): permit on allow / block on block, like an
      // `app` target. Matches when the request host matches ANY resolved host
      // pattern (host-only, mirroring the connect-time injection filter — permit ⟺
      // inject). Empty patterns = unresolved/deleted secret → never matches.
      // A service permission rule governs its SERVICE, not the host: it matches only
      // when this request carries that secret. A level-scope target (no id,
      // none is written) matches by host, failing closed. Mirrors evaluate.rs.
      if (rule.source === PERMISSION_SOURCE && target.secretId !== undefined) {
        if (!(request.injectedSecretIds ?? []).includes(target.secretId))
          return false;
      }
      return target.hostPatterns.some((h) => hostMatches(request.host, h));
    }
  }
};

// Mirror of evaluate.rs `rule_matches`: a non-default rule matches only when it
// names at least one target AND one of them matches. Empty targets = matches
// NOTHING (fail-closed) — "match everything" is the Default Rule's terminal or an
// explicit wildcard, never an empty target list. This also neutralizes an orphaned
// rule whose sole connection/secret target was deleted (the FK cascade leaves zero
// targets). Only non-default rules reach here (the default is pulled separately).
const ruleMatches = (rule: NewRule, request: PolicyRequest): boolean =>
  identityMatches(rule, request) &&
  rule.targets.length > 0 &&
  rule.targets.some((t) => targetMatches(t, rule, request));

interface LevelMatch {
  rank: number;
  rule: NewRule;
}

/** The service a service permission rule governs (its secret or connection
 * target); a rule with neither is its own group. Mirrors `item_key`. */
const serviceKey = (rule: NewRule): string | NewRule => {
  for (const t of rule.targets) {
    if (t.kind === "secret" && t.secretId !== undefined) return t.secretId;
    if (t.kind === "connection") return t.connectionId;
  }
  return rule;
};

/**
 * One level's verdict, from two layers (mirrors `level_match`): the custom
 * layer is first-match over every rule that is not a service permission; the
 * service layer groups permission rules by service, first match inside a service (its
 * tool rows before its switch), strictest across services (earliest on a tie).
 * The stricter layer wins, the custom rule on a tie.
 */
const levelMatch = (
  rules: NewRule[],
  request: PolicyRequest,
): LevelMatch | null => {
  const ordered = inOrder(rules);
  const customRule = ordered.find(
    (r) => r.source !== PERMISSION_SOURCE && ruleMatches(r, request),
  );
  const custom: LevelMatch | null = customRule
    ? { rank: strictnessRank(customRule), rule: customRule }
    : null;
  const decided = new Set<string | NewRule>();
  let service: LevelMatch | null = null;
  for (const rule of ordered) {
    if (rule.source !== PERMISSION_SOURCE) continue;
    const key = serviceKey(rule);
    if (decided.has(key) || !ruleMatches(rule, request)) continue;
    decided.add(key);
    const rank = strictnessRank(rule);
    if (service === null || rank < service.rank) service = { rank, rule };
  }
  if (custom !== null && service !== null)
    return service.rank < custom.rank ? service : custom;
  return custom ?? service;
};

const inOrder = (rules: NewRule[]): NewRule[] => {
  // Stable sort by priority: equal-priority rules keep their loader order,
  // which is `POLICY_RULE_ORDER` (priority, stable id, row id), the same three
  // keys as the gateway's `ORDER BY r.priority, r.logical_id, r.id`. Neither id
  // is on the pure NewRule (they ride as sim metadata), so the loaders set the
  // order of a tie, and it is not derived again here. JS Array.sort is stable,
  // so ties are preserved.
  return [...rules].sort((a, b) => a.priority - b.priority);
};

const toDecision = (rule: NewRule): Decision => {
  if (rule.action === "block") return { action: "block" };
  if (rule.requireApproval) return { action: "allow", requireApproval: true };
  if (rule.rateLimit !== null && rule.rateLimitWindow !== null) {
    return {
      action: "allow",
      rateLimit: rule.rateLimit,
      rateLimitWindow: rule.rateLimitWindow,
    };
  }
  return { action: "allow" };
};

/**
 * Decide `request` against a translated rule set, ATTRIBUTED: the outcome names
 * the deciding rule (or Default Rule). `evaluateNew` collapses it to a bare
 * `Decision` — the corpus-gated contract — so this core IS the engine, not a
 * parallel one.
 *
 * The uniform per-level default law (step 9): each level's verdict is its first
 * matching rule, else its Default Rule; the stricter verdict wins (deny-wins).
 * A level with no rules and no Default Rule contributes no verdict.
 * Default-Block verdicts are gated by the `enforceDeny` carve (managed, non-LLM
 * requests only); explicit rule blocks are unconditional. Mirrors
 * `evaluate_outcome` (evaluate.rs).
 */
export const evaluatePolicyOutcome = (
  rules: NewRule[],
  request: PolicyRequest,
): PolicyOutcome => {
  const orgDefault = rules.find(
    (r) => r.isDefault && r.scope === "organization",
  );
  const workspaceDefault = rules.find(
    (r) => r.isDefault && r.scope === "workspace",
  );
  const orgExplicit = rules.filter(
    (r) => !r.isDefault && r.scope === "organization",
  );
  const workspaceExplicit = rules.filter(
    (r) => !r.isDefault && r.scope === "workspace",
  );

  const orgMatch = levelMatch(orgExplicit, request);
  const workspaceMatch = levelMatch(workspaceExplicit, request);

  // A Default Rule Block is a HARD FLOOR at its level: the org default's Block
  // may not be opened by a workspace ALLOW (only an org allow rule or an org allow
  // posture opens the door), and symmetrically a workspace default Block
  // (allowlist mode) may not be opened by an org ALLOW — an org allow is
  // "permission"; the workspace mirrors the allows it wants.
  const enforceDeny = request.hasInjections && !request.isLlmHost;
  const orgDefaultBlocks = orgDefault?.action === "block" && enforceDeny;
  const workspaceDefaultBlocks =
    workspaceDefault?.action === "block" && enforceDeny;

  // A lone org ALLOW can't punch through the workspace default Block (allowlist
  // mode) — drop it so it falls through to the deny-default. An org BLOCK still
  // applies (it only tightens). Approval/rate rules are action "allow", so they
  // defer too — symmetric with the org floor below.
  const effectiveOrg =
    workspaceMatch === null &&
    orgMatch?.rule.action === "allow" &&
    workspaceDefaultBlocks
      ? null
      : orgMatch;

  // A lone workspace ALLOW can't punch through the org default Block — drop it so it
  // falls through to the deny-default. A workspace BLOCK still applies (it only
  // tightens); an allow-posture org lets the workspace allow win.
  const effectiveWorkspace =
    orgMatch === null &&
    workspaceMatch?.rule.action === "allow" &&
    orgDefaultBlocks
      ? null
      : workspaceMatch;

  // Combine the two level results by strictest (lower rank = stricter); on a tie
  // keep the org match (reduce's left bias) so the org rate modifier wins,
  // matching the oracle's org-first Pass 3.
  const candidates = [effectiveOrg, effectiveWorkspace].filter(
    (m): m is LevelMatch => m !== null,
  );
  if (candidates.length > 0) {
    const best = candidates.reduce((a, b) => (b.rank < a.rank ? b : a));
    return { kind: "rule", rule: best.rule };
  }

  // No explicit rule survived → the level defaults decide; deny wins.
  // Attribution is org-first (the org default is checked first at the gateway).
  if (orgDefaultBlocks) {
    return {
      kind: "denyDefault",
      level: "organization",
      rule: orgDefault ?? null,
    };
  }
  if (workspaceDefaultBlocks) {
    return {
      kind: "denyDefault",
      level: "workspace",
      rule: workspaceDefault ?? null,
    };
  }
  return { kind: "allow", managed: enforceDeny };
};

/** Collapse an attributed outcome to the bare corpus-contract `Decision`. */
export const outcomeToDecision = (outcome: PolicyOutcome): Decision => {
  switch (outcome.kind) {
    case "rule":
      return toDecision(outcome.rule);
    case "denyDefault":
      return { action: "block", byDefault: true };
    case "allow":
      return { action: "allow" };
  }
};

/**
 * Decide `request` against a translated rule set — the corpus-gated contract
 * (`evaluateNew(translatePolicy(state)) == evaluateOracle(state)`). A thin
 * collapsing wrapper over `evaluatePolicyOutcome`.
 */
export const evaluateNew = (
  rules: NewRule[],
  request: PolicyRequest,
): Decision => outcomeToDecision(evaluatePolicyOutcome(rules, request));
