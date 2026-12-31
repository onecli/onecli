import { db } from "@onecli/db";
import { ServiceError } from "../../services/errors";
import {
  getAppPermissionDefinition,
  hostPatternsOf,
  type AppPermissionDefinition,
  type AppTool,
} from "../../apps/app-permissions";
import { hostMatches, isLlmHost } from "../../lib/path-match";
import { allRuleVariants } from "../policy-translation/translate/app-catalog";
import { evaluatePolicyOutcome } from "../policy-translation/evaluator";
import type { NewRule, PolicyRequest } from "../policy-translation/types";
import type { ProvenanceRuleRef } from "../policy-simulate/sim-rule";
import {
  loadInjectionRules,
  loadRulesForSimulation,
  type SimRuleRow,
} from "../policy-simulate/load-rules";
import type { AccessLimitInput } from "../../validations/policy";
import { getAccessLimits } from "../../providers/hooks/access-limits";
import {
  principalsForVault,
  vaultProfileOf,
  resolvePrincipalSet,
  vaultOnly,
  type PrincipalSet,
} from "../policy-simulate/principal-set";
import { loadConnectionProviders } from "../policy-simulate/connection-providers";
import { EMPTY_VAULT_POOL, loadVaultPool } from "../policy-simulate/vault-pool";
import { loadSecretHosts } from "../policy-simulate/secret-hosts";
import { toSimRule, type SimRule } from "../policy-simulate/sim-rule";
import { buildInjectionProbe, grantedSecretIdsOn } from "./injection";

// The per-tool "effective permissions" reflection behind the App
// Permissions panel (step 9.7b): what the ENFORCED (published) v2 rules decide
// for each catalog tool of a provider, computed with the same engine, inputs,
// and two-level composition the gateway uses. Per tool, every catalog
// path×method variant is synthesized into a concrete request (see
// `synthesizePath`) and run through `evaluatePolicyOutcome`; the variants
// aggregate into one verdict, or `mixed` when they disagree. Read-only — the
// panel's editing moved to the Policy console.
//
// HONESTY NOTES (deliberate, documented):
// - A rule targeting a CONCRETE sub-path narrower than a tool's pattern is not
//   visible to a representative request (it would need pattern-intersection
//   analysis) — the same inherent limit as any per-tool summary.
// - Body conditions cannot be exercised (no body input) — conditioned rules
//   that would match live cannot match here, an inherent limit of any static
//   summary.
// - A `graphqlOps`-tagged tool's variants synthesize a REPRESENTATIVE body of
//   the tool's own kind (a minimal pure query / a minimal mutation), so the
//   fail-closed classifier resolves the same way it will live and the panel's
//   verdict matches the gateway. (Without a body, every GraphQL-tagged query
//   tool would fail-close to "mutation" and misreport as blocked.) An
//   `lfsOps`-tagged tool gets a minimal Git LFS batch of its own operation,
//   for the same reason.
// - `hasInjections` is DERIVED per tool host from the agent's credential pools
//   (the injection-probe approximation, hoisted once per request); the response
//   discloses whether a credential is attached so a "Not managed" wall on an
//   unconnected app reads correctly.
//
// REDACTION CONTRACT (this file is its canonical home): org rule
// DETAILS are org-admin-only; a non-admin sees `redacted: true` provenance and
// org rules are excluded from the `variesByIdentity` disclosure count.
// `orgResources` deliberately discloses the org rule's repo/folder VALUES —
// never the rule's name or identity — to workspace viewers: the same posture as
// the rate-limit values above, and for GitHub the repo list is already visible
// via the connection's own metadata.
//
// RESPONSE CONSTRAINT: tool endpoint mappings (hostPattern/pathPattern/method)
// NEVER serialize — per-tool id + verdict + provenance only (the client-safe
// summary already carries names/descriptions; the leak is pinned by test).

export type EffectiveToolVerdict =
  | "allow"
  | "approval"
  | "block"
  /** Variants (or a group's tools) disagree — shown as "Varies"/"Mixed". */
  | "mixed"
  /** No rule applies and the traffic is unmanaged (no credential, or an LLM
   * host) — the enforce-deny carve passes it through. */
  | "unmanaged";

export type EffectiveProvenance =
  | { kind: "rule"; scope: "organization"; redacted: true }
  | {
      kind: "rule";
      scope: "organization" | "workspace";
      rule: ProvenanceRuleRef;
    }
  /** A level's Default Rule blocked (the deny-default terminal). */
  | { kind: "default"; scope: "organization" | "workspace" };

/** What the ORG level alone says about a tool — the ceiling the workspace may
 * tighten under but never loosen past. Derived from an org-rules-only engine
 * run, so it stays visible even when a stricter workspace rule wins the combined
 * verdict. Carries no rule ref (members may learn THAT the org constrains,
 * never which rule — the §2.9 redaction posture). `null` = the org is silent
 * (no matching rule, allow posture, or the enforce-deny carve passed it). */
export type OrgCeilingVerdict = "allow" | "approval" | "block";

export interface EffectiveToolResult {
  toolId: string;
  verdict: EffectiveToolVerdict;
  /** Modifier values of the deciding allow rule (disclosed even when the org
   * rule's NAME is redacted — the simulate contract's accepted disclosure). */
  rateLimit: number | null;
  rateLimitWindow: string | null;
  /** Attribution; null when variants disagree, or when allowed purely by an
   * allow-posture default / unmanaged pass. */
  decidedBy: EffectiveProvenance | null;
  orgCeiling: OrgCeilingVerdict | null;
}

export interface EffectiveToolGroupResult {
  category: "read" | "write";
  /** The group rollup: the common tool verdict, else "mixed". */
  verdict: EffectiveToolVerdict;
  tools: EffectiveToolResult[];
}

export interface EffectiveAppPermissionsResult {
  provider: string;
  basis: {
    /** true: as an agent session on the vault is matched. false: the
     * baseline (only any-identity rules match). */
    asSession: boolean;
    /** Whether any of the provider's hosts has a credential attached for this
     * basis (derived — the injection-probe approximation). */
    credentialAttached: boolean;
    scope: "organization" | "workspace";
  };
  /** Identity-scoped rules relevant to this provider that the BASELINE view
   * cannot show (they only match specific people, groups or vaults), scoped to the
   * viewer's visibility like `bodyConditionsSkipped`. */
  variesByIdentity: number;
  /** The ORG's resource boundary ("Resources") for this (agent, connection) —
   * how far the organization allows the credential to reach, which a workspace
   * selection narrows within but can never exceed. Only computed for an
   * explicit `asSession` + `connectionId`; null = the org does not restrict (or
   * no explicit basis). Discloses values only — see the redaction contract. */
  orgResources: AccessLimitInput | null;
  /** What the credential actually reaches: the org boundary composed with the
   * workspace's selection. An empty list means the two do not overlap and the
   * credential reaches nothing (the gateway refuses every request). */
  effectiveResources: AccessLimitInput | null;
  groups: EffectiveToolGroupResult[];
}

export interface EffectiveAppPermissionsInput {
  provider: string;
  /** Reflect as an agent session on the vault is matched, with the vault's
   * profile. Workspace scope only. */
  asSession?: boolean;
  /** Reflect for ONE specific connection: synthesized requests carry it as the
   * winning injected connection, so per-account rules bind exactly as the
   * gateway would. Absent = the provider-level view (per-account differences
   * fold to `mixed`). Workspace scope only, like `asSession`. */
  connectionId?: string;
}

export interface EffectiveAppPermissionsCtx {
  scope: "organization" | "workspace";
  organizationId: string;
  /** Required at workspace scope; absent at org scope. */
  workspaceId?: string;
  /** Org-admin viewers see org rule details; everyone else gets redaction. */
  viewerSeesOrgRules: boolean;
}

/** The substitution token for `*` slots when synthesizing a concrete request
 * from a catalog pattern. Deliberately collision-proof: no catalog pattern or
 * plausible rule path contains the literal segment `oc-any`, so a synthesized
 * request can only match a rule the way the PATTERN semantics allow — never by
 * a lucky literal collision with a concrete rule path. */
const TOKEN = "oc-any";

/** Synthesize a concrete request path that hits `pattern` under `pathMatches`
 * semantics (which treat the REQUEST path literally): every `*` — a standalone
 * segment, a trailing `/*`, or an intra-segment `prefix*suffix` — is replaced
 * with the token in place. Verified against lib/path-match.ts: a trailing `/*`
 * prefix accepts prefix+token; a mid-path segment glob accepts any single
 * segment; an intra-segment glob accepts the token inline. */
export const synthesizePath = (pattern: string): string => {
  if (pattern === "*") return `/${TOKEN}`;
  return pattern
    .split("/")
    .map((segment) => segment.replaceAll("*", TOKEN))
    .join("/");
};

/** Synthesize a concrete host for a (possibly wildcarded) host pattern —
 * `hostMatches` allows a single leading/trailing `*` with ≥1 substituted char. */
export const synthesizeHost = (pattern: string): string =>
  pattern.replaceAll("*", TOKEN);

/** Synthesize the representative request body for a tool: GraphQL-tagged
 * tools get a minimal document of their own kind and LFS-tagged tools a
 * minimal batch of their own operation (so the fail-closed classifiers
 * resolve exactly as they will live - see the honesty note above);
 * everything else stays body-less. The bodies are the smallest valid
 * members of each class under both ports' classifiers. */
export const synthesizeBody = (tool: AppTool): string | undefined => {
  if (tool.graphqlOps === "query")
    return JSON.stringify({ query: `query { ${TOKEN} }` });
  if (tool.graphqlOps === "mutation")
    return JSON.stringify({ query: `mutation { ${TOKEN} }` });
  if (tool.lfsOps) return JSON.stringify({ operation: tool.lfsOps });
  return undefined;
};

/** Load the injection POOL (host patterns + connected-connection providers) —
 * the whole fenced pool for the agent-less BASELINE only. An agent draws
 * nothing here (step 7: its rules are the whole story, folded in by the shared
 * `buildInjectionProbe`). The queries run ONCE per request. Org scope probes
 * the org-level pool only. */
const loadInjectionPool = async (
  asSession: boolean,
  ctx: EffectiveAppPermissionsCtx,
): Promise<{ secretHostPatterns: string[]; providers: string[] }> => {
  // An agent has no baseline pool: everything it can be handed comes from its
  // rules, which `buildInjectionProbe` folds in from the injection rule set.
  // (Reading the frozen per-agent grant tables here would both miss every
  // rule-made grant and keep counting revoked ones.)
  if (asSession) {
    return { secretHostPatterns: [], providers: [] };
  }
  const poolWhere =
    ctx.scope === "workspace"
      ? {
          OR: [
            { workspaceId: ctx.workspaceId },
            { organizationId: ctx.organizationId, scope: "organization" },
          ],
        }
      : { organizationId: ctx.organizationId, scope: "organization" };
  const [secrets, connections] = await Promise.all([
    db.secret.findMany({
      where: { ...poolWhere, deletedAt: null },
      select: { hostPattern: true },
    }),
    db.appConnection.findMany({
      where: { ...poolWhere, status: "connected", deletedAt: null },
      select: { provider: true },
    }),
  ]);
  return {
    secretHostPatterns: secrets.map((s) => s.hostPattern),
    providers: [...new Set(connections.map((c) => c.provider))],
  };
};

interface VariantEval {
  /** Verdict + modifier values folded into one equality key — a rate/approval
   * DIFFERENCE between variants surfaces as `mixed`. Provenance is NOT folded
   * in: two rules producing the SAME verdict must not read as `mixed` (and the
   * verdict must not vary by viewer, since org provenance redacts). */
  key: string;
  verdict: Exclude<EffectiveToolVerdict, "mixed">;
  rateLimit: number | null;
  rateLimitWindow: string | null;
  decidedBy: EffectiveProvenance | null;
  orgCeiling: OrgCeilingVerdict | null;
}

/** Strictest-wins fold for ceilings (block > approval > allow > silent):
 * variants or per-account runs that disagree lock at the tightest answer —
 * over-locking a path-split tool is safe, under-locking invites the
 * "clicked one thing, got another" save. Mirrors the engine's
 * strictest-combine direction. */
const CEILING_RANK: Record<OrgCeilingVerdict, number> = {
  allow: 1,
  approval: 2,
  block: 3,
};

const foldCeilings = (
  ceilings: (OrgCeilingVerdict | null)[],
): OrgCeilingVerdict | null =>
  ceilings.reduce<OrgCeilingVerdict | null>(
    (a, b) =>
      b === null ? a : a === null || CEILING_RANK[b] > CEILING_RANK[a] ? b : a,
    null,
  );

/** The org level evaluated ALONE — the same request, org rules only, so org
 * per-connection targets and the enforce-deny carve bind exactly as live. The
 * corpus-gated engine core is reused unchanged; only the input set narrows. */
const orgCeilingOf = (
  engineRules: NewRule[],
  request: PolicyRequest,
): OrgCeilingVerdict | null => {
  const outcome = evaluatePolicyOutcome(
    engineRules.filter((r) => r.scope === "organization"),
    request,
  );
  if (outcome.kind === "rule") {
    if (outcome.rule.action === "block") return "block";
    return outcome.rule.requireApproval ? "approval" : "allow";
  }
  if (outcome.kind === "denyDefault") return "block";
  // Managed allow-posture pass or the unmanaged carve: the org imposes nothing.
  return null;
};

const provenanceKey = (p: EffectiveProvenance | null): string => {
  if (p === null) return "none";
  if (p.kind === "default") return `default:${p.scope}`;
  if ("redacted" in p) return "rule:org:redacted";
  return `rule:${p.scope}:${p.rule.logicalId}`;
};

const evaluateVariant = (
  simRules: SimRule[],
  engineRules: NewRule[],
  request: PolicyRequest,
  viewerSeesOrgRules: boolean,
): VariantEval => {
  const outcome = evaluatePolicyOutcome(engineRules, request);
  const orgCeiling = orgCeilingOf(engineRules, request);
  if (outcome.kind === "rule") {
    const sim = simRules.find((s) => s.rule === outcome.rule);
    if (!sim) throw new Error("effective-tools: matched rule lost metadata");
    const decidedBy: EffectiveProvenance =
      sim.meta.scope === "organization" && !viewerSeesOrgRules
        ? { kind: "rule", scope: "organization", redacted: true }
        : {
            kind: "rule",
            scope: sim.meta.scope,
            rule: {
              logicalId: sim.meta.logicalId,
              name: sim.meta.name,
              source: sim.meta.source,
              action: sim.rule.action,
              requireApproval: sim.rule.requireApproval,
              rateLimit: sim.rule.rateLimit,
              rateLimitWindow: sim.rule.rateLimitWindow,
            },
          };
    if (outcome.rule.action === "block") {
      return {
        key: "block",
        verdict: "block",
        rateLimit: null,
        rateLimitWindow: null,
        decidedBy,
        orgCeiling,
      };
    }
    // An approval rule short-circuits before the rate arms at the gateway
    // (evaluate.rs / evaluator.ts `toDecision`), so its stored rate is never
    // enforced — don't disclose it.
    if (outcome.rule.requireApproval) {
      return {
        key: "approval",
        verdict: "approval",
        rateLimit: null,
        rateLimitWindow: null,
        decidedBy,
        orgCeiling,
      };
    }
    const rateLimit = outcome.rule.rateLimit;
    const rateLimitWindow = outcome.rule.rateLimitWindow;
    return {
      key: `allow|${rateLimit ?? ""}|${rateLimitWindow ?? ""}`,
      verdict: "allow",
      rateLimit,
      rateLimitWindow,
      decidedBy,
      orgCeiling,
    };
  }
  if (outcome.kind === "denyDefault") {
    const decidedBy: EffectiveProvenance = {
      kind: "default",
      scope: outcome.level,
    };
    return {
      key: "block",
      verdict: "block",
      rateLimit: null,
      rateLimitWindow: null,
      decidedBy,
      orgCeiling,
    };
  }
  // No rule matched, no default blocked: managed → allowed by the level
  // posture; unmanaged → the enforce-deny carve passes it through untouched.
  const verdict = outcome.managed ? "allow" : "unmanaged";
  return {
    key: verdict === "allow" ? "allow||" : "unmanaged",
    verdict,
    rateLimit: null,
    rateLimitWindow: null,
    decidedBy: null,
    orgCeiling,
  };
};

/** Fold variant evaluations into one per-tool result: identical verdict+modifier
 * keys collapse to that verdict; any disagreement → `mixed`. Attribution is kept
 * only when every variant points at the SAME rule/default — a uniform verdict
 * reached via different rules is truthful but can't name one. */
const aggregateVariants = (
  toolId: string,
  evals: VariantEval[],
): EffectiveToolResult => {
  const first = evals[0];
  if (!first) {
    // A catalog tool always has ≥1 variant; defensive only.
    return {
      toolId,
      verdict: "unmanaged",
      rateLimit: null,
      rateLimitWindow: null,
      decidedBy: null,
      orgCeiling: null,
    };
  }
  // The ceiling folds independently of the combined-verdict key: a ceiling
  // difference between path variants must not read as `mixed`, and a `mixed`
  // combined verdict can still carry a definite (strictest) ceiling lock.
  const orgCeiling = foldCeilings(evals.map((e) => e.orgCeiling));
  if (evals.every((e) => e.key === first.key)) {
    const sameSource = evals.every(
      (e) => provenanceKey(e.decidedBy) === provenanceKey(first.decidedBy),
    );
    return {
      toolId,
      verdict: first.verdict,
      rateLimit: first.rateLimit,
      rateLimitWindow: first.rateLimitWindow,
      decidedBy: sameSource ? first.decidedBy : null,
      orgCeiling,
    };
  }
  return {
    toolId,
    verdict: "mixed",
    rateLimit: null,
    rateLimitWindow: null,
    decidedBy: null,
    orgCeiling,
  };
};

/** Fold the per-account runs of a provider-level view into one: tools that
 * agree across every connected account keep their verdict (and provenance when
 * uniform); any disagreement is `mixed` — the truthful provider-level answer
 * once decisions bind per-connection. */
const foldGroupRuns = (
  runs: EffectiveToolGroupResult[][],
): EffectiveToolGroupResult[] => {
  const first = runs[0];
  if (!first || runs.length === 1) return first ?? [];
  const toolKey = (t: EffectiveToolResult) =>
    `${t.verdict}|${t.rateLimit ?? ""}|${t.rateLimitWindow ?? ""}`;
  return first.map((group, gi) => {
    const tools = group.tools.map((tool, ti) => {
      const across = runs.map((r) => r[gi]?.tools[ti] ?? tool);
      // Same independence as the variant fold: per-account ceiling
      // disagreement locks at the strictest, never flips the verdict.
      const orgCeiling = foldCeilings(across.map((t) => t.orgCeiling));
      if (across.every((t) => toolKey(t) === toolKey(tool))) {
        const sameSource = across.every(
          (t) => provenanceKey(t.decidedBy) === provenanceKey(tool.decidedBy),
        );
        return sameSource
          ? { ...tool, orgCeiling }
          : { ...tool, decidedBy: null, orgCeiling };
      }
      return {
        toolId: tool.toolId,
        verdict: "mixed" as const,
        rateLimit: null,
        rateLimitWindow: null,
        decidedBy: null,
        orgCeiling,
      };
    });
    const firstVerdict = tools[0]?.verdict ?? "unmanaged";
    const verdict = tools.every((t) => t.verdict === firstVerdict)
      ? firstVerdict
      : ("mixed" as const);
    return { category: group.category, verdict, tools };
  });
};

/** The pure per-request core, shared with the connection reflection (endpoint
 * B computes it once per agent): per catalog tool → per variant → synthesize →
 * evaluate → aggregate, plus the credential-attached signal. */
export const computeEffectiveGroups = (input: {
  def: AppPermissionDefinition;
  simRules: SimRule[];
  engineRules: NewRule[];
  principals: PrincipalSet;
  probe: (host: string) => boolean;
  viewerSeesOrgRules: boolean;
  /** The agent's secrets that inject on a host, carried by the synthesized
   * requests so service permissions on them decide as at the gateway. Absent =
   * none. */
  secretIdsOn?: (host: string) => string[];
  /** The winning injected connection the synthesized requests carry — absent =
   * no winner, so resolved connection targets never match (the gateway law). */
  winningConnectionId?: string;
}): {
  groups: EffectiveToolGroupResult[];
  credentialAttached: boolean;
} => {
  const baseRequest = {
    userIds: input.principals.userIds,
    groupIds: input.principals.groupIds,
    ...(input.principals.profileId !== undefined
      ? { profileId: input.principals.profileId }
      : {}),
  };
  let credentialAttached = false;
  const groups: EffectiveToolGroupResult[] = input.def.groups.map((group) => {
    // Concrete tools only — the group rollup plays the "All read/write" role;
    // the wildcard is a compact authoring alias, not a distinct endpoint.
    const tools = group.tools.map((tool) => {
      const host = synthesizeHost(tool.hostPattern);
      if (input.probe(host)) credentialAttached = true;
      const body = synthesizeBody(tool);
      const evals = allRuleVariants(tool).map((variant) =>
        evaluateVariant(
          input.simRules,
          input.engineRules,
          {
            ...baseRequest,
            host,
            path: synthesizePath(variant.pathPattern),
            // Every catalog tool declares a method (pinned by
            // read-wildcard-coverage.test.ts); GET is a defensive fallback.
            method: variant.method ?? "GET",
            body,
            hasInjections: input.probe(host),
            isLlmHost: isLlmHost(host),
            winningConnectionId: input.winningConnectionId,
            injectedSecretIds: input.secretIdsOn?.(host) ?? [],
          },
          input.viewerSeesOrgRules,
        ),
      );
      return aggregateVariants(tool.id, evals);
    });
    const firstVerdict = tools[0]?.verdict ?? "unmanaged";
    const verdict = tools.every((t) => t.verdict === firstVerdict)
      ? firstVerdict
      : "mixed";
    return { category: group.category, verdict, tools };
  });
  return { groups, credentialAttached };
};

export const effectiveAppPermissions = async (
  input: EffectiveAppPermissionsInput,
  ctx: EffectiveAppPermissionsCtx,
): Promise<EffectiveAppPermissionsResult> => {
  const def = getAppPermissionDefinition(input.provider);
  if (!def) {
    throw new ServiceError(
      "NOT_FOUND",
      `No permission catalog for provider: ${input.provider}`,
    );
  }
  if (ctx.scope === "workspace" && !ctx.workspaceId) {
    throw new ServiceError("BAD_REQUEST", "Vault scope requires a vault.");
  }

  // Baseline when not asked for.
  const asSession = input.asSession === true;
  if (asSession && ctx.scope !== "workspace") {
    throw new ServiceError(
      "BAD_REQUEST",
      "asSession reads one vault. Name the vault.",
    );
  }

  // Same fence for an explicit connection: it must be THIS provider's and
  // visible to the caller's scope (workspace-owned or org-shared) — a foreign id
  // is simply not found (existence is never revealed across the fence).
  let connection: { id: string } | null = null;
  if (input.connectionId !== undefined) {
    if (ctx.scope !== "workspace") {
      throw new ServiceError(
        "BAD_REQUEST",
        "Connection-scoped reflection is vault-level.",
      );
    }
    connection = await db.appConnection.findFirst({
      where: {
        deletedAt: null,
        id: input.connectionId,
        provider: input.provider,
        OR: [
          { workspaceId: ctx.workspaceId },
          { organizationId: ctx.organizationId, scope: "organization" },
        ],
      },
      select: { id: true },
    });
    if (!connection) {
      throw new ServiceError("NOT_FOUND", "Connection not found.");
    }
  }

  const orgBase = {
    scope: "organization" as const,
    organizationId: ctx.organizationId,
  };
  const workspaceBase =
    ctx.scope === "workspace" && ctx.workspaceId
      ? { scope: "workspace" as const, workspaceId: ctx.workspaceId }
      : null;

  const [
    orgRows,
    workspaceRows,
    orgInjectRows,
    workspaceInjectRows,
    principals,
    secretHosts,
    connectionProviders,
    pool,
    vaultPool,
  ] = await Promise.all([
    loadRulesForSimulation(orgBase, "published"),
    workspaceBase
      ? loadRulesForSimulation(workspaceBase, "published")
      : Promise.resolve([]),
    // Injection rules keep `equipment`; the decision rules above drop it.
    loadInjectionRules(orgBase, "published"),
    workspaceBase
      ? loadInjectionRules(workspaceBase, "published")
      : Promise.resolve([]),
    // The `asSession &&` clause is load-bearing: the BASELINE view must
    // not inherit the workspace's users/groups, or identity-scoped verdicts
    // would leak into it while `variesByIdentity` reports 0.
    // The vault's profile rides with a session, as the gateway matches it.
    // The baseline has none.
    asSession && ctx.workspaceId
      ? Promise.all([
          resolvePrincipalSet(ctx.workspaceId, ctx.organizationId),
          vaultProfileOf(ctx.workspaceId, ctx.organizationId),
        ]).then(([set, profileId]) => principalsForVault(set, profileId))
      : Promise.resolve({ userIds: [], groupIds: [] }),
    loadSecretHosts(ctx.organizationId, ctx.workspaceId ?? ""),
    loadConnectionProviders(ctx.organizationId, ctx.workspaceId ?? ""),
    loadInjectionPool(asSession, ctx),
    ctx.workspaceId
      ? loadVaultPool(ctx.organizationId, ctx.workspaceId)
      : Promise.resolve(EMPTY_VAULT_POOL),
  ]);

  const allRows = [...orgRows, ...workspaceRows];
  const injectRows = [...orgInjectRows, ...workspaceInjectRows];
  const simRules: SimRule[] = allRows.map((row) =>
    toSimRule(row, secretHosts, connectionProviders),
  );
  const engineRules = simRules.map((s) => s.rule);

  // The injectable-credential predicate for the deny-default carve. Fed the
  // INJECTION rules (equipment included, as `inject_select` walks them), not the
  // decision set — otherwise a selective agent's credentials are invisible here
  // and its tools read "unmanaged" when the gateway would call them managed.
  const probe = buildInjectionProbe({
    asSession,
    poolSecretHostPatterns: pool.secretHostPatterns,
    poolProviders: pool.providers,
    rules: injectRows,
    principals,
    secretHosts,
    connectionProviders,
    // Never outside the vault, as the gateway.
    vault: vaultOnly(principals) ? vaultPool : undefined,
  });

  const runCompute = (winningConnectionId?: string) =>
    computeEffectiveGroups({
      def,
      simRules,
      engineRules,
      principals,
      probe,
      viewerSeesOrgRules: ctx.viewerSeesOrgRules,
      ...(asSession
        ? {
            secretIdsOn: grantedSecretIdsOn(
              injectRows,
              principals,
              secretHosts,
            ),
          }
        : {}),
      winningConnectionId,
    });

  // Per-connection accuracy. An explicit connection reflects with it as the
  // winner. The provider-level view may VARY by account once resolved
  // connection targets name this provider — evaluate once per connected
  // account and fold disagreements to `mixed`; with no connection rules the
  // single no-winner pass is byte-identical to the pre-per-connection view.
  const hasConnectionRules = engineRules.some((r) =>
    r.targets.some(
      (t) => t.kind === "connection" && t.provider === input.provider,
    ),
  );
  const providerConnectionIds = [...connectionProviders.entries()]
    .filter(([, p]) => p === input.provider)
    .map(([id]) => id);
  let folded: {
    groups: EffectiveToolGroupResult[];
    credentialAttached: boolean;
  };
  if (connection) {
    folded = runCompute(connection.id);
  } else if (hasConnectionRules && providerConnectionIds.length > 0) {
    const runs = providerConnectionIds.map((id) => runCompute(id));
    folded = {
      groups: foldGroupRuns(runs.map((r) => r.groups)),
      credentialAttached: runs.some((r) => r.credentialAttached),
    };
  } else {
    folded = runCompute();
  }
  const { groups, credentialAttached } = folded;

  // Identity-scoped rules relevant to this provider — what the BASELINE view
  // cannot show. Relevance is decidable cheaply: app targets by provider
  // (connection targets already resolved to app), secret/network targets when
  // their pattern matches a CONCRETE catalog host of the provider (wildcard
  // tool hosts are skipped — undecidable without intersection machinery).
  // Scoped to the viewer's visibility, like bodyConditionsSkipped: org rules
  // are org-rule information.
  const concreteHosts = [
    ...new Set(
      def.groups
        .flatMap((g) => g.tools.flatMap((t) => hostPatternsOf(t)))
        .filter((h) => !h.includes("*")),
    ),
  ];
  const disclosable = ctx.viewerSeesOrgRules
    ? simRules
    : simRules.filter((s) => s.meta.scope === "workspace");
  const variesByIdentity = disclosable.filter((s) => {
    if (s.rule.isDefault || s.rule.identities.length === 0) return false;
    return s.rule.targets.some((t) => {
      if (t.kind === "app") return t.provider === input.provider;
      // A RESOLVED connection target carries its provider; unresolved
      // (provider-less) ones never match anything, so they can't vary either.
      if (t.kind === "connection") return t.provider === input.provider;
      if (t.kind === "network")
        return concreteHosts.some((h) => hostMatches(h, t.hostPattern));
      if (t.kind === "secret")
        return t.hostPatterns.some((p) =>
          concreteHosts.some((h) => hostMatches(h, p)),
        );
      return false;
    });
  }).length;

  return {
    provider: input.provider,
    basis: {
      asSession,
      credentialAttached,
      scope: ctx.scope,
    },
    variesByIdentity,
    ...accessLimits(
      asSession && connection
        ? {
            orgInjectRows,
            workspaceInjectRows,
            principals,
            connectionId: connection.id,
          }
        : null,
    ),
    groups,
  };
};

/** The org boundary and the effective (composed) scope for the basis, or nulls
 * when the reflection has no explicit (agent, connection) to reason about. */
const accessLimits = (
  basis: {
    orgInjectRows: SimRuleRow[];
    workspaceInjectRows: SimRuleRow[];
    principals: PrincipalSet;
    connectionId: string;
  } | null,
): {
  orgResources: AccessLimitInput | null;
  effectiveResources: AccessLimitInput | null;
} => {
  if (!basis) return { orgResources: null, effectiveResources: null };
  const { org, effective } = getAccessLimits().reflect({
    orgRows: basis.orgInjectRows,
    workspaceRows: basis.workspaceInjectRows,
    principals: basis.principals,
    connectionId: basis.connectionId,
  });
  return { orgResources: org, effectiveResources: effective };
};
