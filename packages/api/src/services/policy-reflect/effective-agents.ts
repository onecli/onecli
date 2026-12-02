import { db } from "@onecli/db";
import { ServiceError } from "../../services/errors";
import { getAppPermissionDefinition } from "../../apps/app-permissions";
import {
  loadInjectionRules,
  loadRulesForSimulation,
} from "../policy-simulate/load-rules";
import {
  agentProfilesOf,
  principalsForAgent,
  resolvePrincipalSet,
} from "../policy-simulate/principal-set";
import { loadConnectionProviders } from "../policy-simulate/connection-providers";
import { loadVaultPool } from "../policy-simulate/vault-pool";
import { loadSecretHosts } from "../policy-simulate/secret-hosts";
import { toSimRule, type SimRule } from "../policy-simulate/sim-rule";
import {
  computeEffectiveGroups,
  rollupToolStatus,
  type ToolRollupStatus,
} from "./effective-tools";
import {
  buildInjectionProbe,
  grantedSecretIdsOn,
  injectionIdentityMatches,
} from "./injection";
import {
  toProvenance,
  type CredentialProvenance,
  type RuleRef,
} from "./effective-credentials";

// The per-agent reflection behind the connection "agent access" dialog
// (step 9.7b): for every agent in the caller's workspace, TWO axes —
//
// 1. CREDENTIAL (primary): would this connection inject for the agent, under
//    the same laws as the effective-credentials reflection (inject_select.rs):
//    the agent is attached ("viaRule") iff GRANTED by a published, enabled
//    allow rule (`equipment` ones included) with an EXPLICIT matching identity
//    whose target names this connection (`connection.appConnectionId`) or its
//    provider pool (`app` + `connectionScope` matching the connection's level);
//    otherwise "none". Empty identities never inject.
// 2. DECISIONS (secondary): the per-tool rollup of the provider's catalog under
//    the same engine as the effective-app-permissions reflection —
//    `{allowedTools, totalTools, anyApproval, anyRateLimit}` where "allowed"
//    counts allow/approval/unmanaged verdicts (reachable), and blocked/mixed
//    don't. A catalog-less provider has NO rollup (`decisions: null`) — policy
//    rules can't target its endpoints, so "0 of 0" would be a lie.
//
// Fencing: the connection must be workspace-owned or org-scoped in the caller's
// org; agents are the caller's workspace's. Perf: the rule set, pools, and the
// principal set load ONCE — the principal set is workspace-derived, so every
// agent in the workspace shares it.
//
// REDACTION: org rule provenance follows the simulate contract (names are
// org-admin-only; multiple org refs collapse to one redacted marker).

export type AgentCredentialStatus =
  | { status: "full" }
  | { status: "viaRule"; provenance: CredentialProvenance[] }
  | { status: "none" };

/** The EFFECTIVE access headline (the user decision — lead with what the agent
 * can DO, not whether a credential is attached): can it actually use this
 * connection under the rules? */
export type AgentAccessStatus =
  /** Attached and every tool reachable. */
  | "usable"
  /** Attached, some tools blocked or need approval. */
  | "limited"
  /** Attached but every tool blocked by a rule. */
  | "blocked"
  /** No credential attached — can't use the connection at all. */
  | "none"
  /** Attached, but a custom app with no catalog to evaluate. */
  | "unknown";

export interface EffectiveAgentEntry {
  agentId: string;
  name: string;
  /** The headline: effective access under the rules. */
  access: AgentAccessStatus;
  /** How the credential is (or isn't) attached — the secondary detail. */
  credential: AgentCredentialStatus;
  decisions: {
    allowedTools: number;
    totalTools: number;
    anyApproval: boolean;
    anyRateLimit: boolean;
  } | null;
}

export interface EffectiveAgentsResult {
  connectionId: string;
  provider: string;
  /** false = no permission catalog — the decisions axis is absent by honesty. */
  catalog: boolean;
  agents: EffectiveAgentEntry[];
}

export interface EffectiveAgentsCtx {
  workspaceId: string;
  organizationId: string;
  viewerSeesOrgRules: boolean;
}

export const effectiveAgents = async (
  connectionId: string,
  ctx: EffectiveAgentsCtx,
): Promise<EffectiveAgentsResult> => {
  // Fence — workspace-owned OR org-scoped in the caller's org; a foreign
  // connection is simply not found (existence is never revealed across it).
  const workspace = await db.workspace.findUnique({
    where: { id: ctx.workspaceId },
    select: { organizationId: true },
  });
  const connection = await db.appConnection.findFirst({
    where: {
      deletedAt: null,
      id: connectionId,
      OR: [
        { workspaceId: ctx.workspaceId },
        ...(workspace?.organizationId
          ? [
              {
                organizationId: workspace.organizationId,
                scope: "organization",
              },
            ]
          : []),
      ],
    },
    select: { id: true, provider: true, scope: true, workspaceId: true },
  });
  if (!connection) throw new ServiceError("NOT_FOUND", "Connection not found");

  const connectionLevel: "organization" | "workspace" =
    connection.scope === "organization" ? "organization" : "workspace";
  const def = getAppPermissionDefinition(connection.provider);

  const agents = await db.agent.findMany({
    where: { workspaceId: ctx.workspaceId },
    select: { id: true, name: true },
    orderBy: { createdAt: "desc" },
  });

  const [
    orgRows,
    workspaceRows,
    orgInjectRows,
    workspaceInjectRows,
    secretHosts,
    connectionProviders,
    workspacePrincipals,
    profiles,
    vaultPool,
  ] = await Promise.all([
    loadRulesForSimulation(
      { scope: "organization", organizationId: ctx.organizationId },
      "published",
    ),
    loadRulesForSimulation(
      { scope: "workspace", workspaceId: ctx.workspaceId },
      "published",
    ),
    // Injection rules keep `equipment` (the decision rules above drop it) —
    // they are what an agent's access is actually made of (step 7: every
    // agent is rule-selected; there is no all-mode pool arm left).
    loadInjectionRules(
      { scope: "organization", organizationId: ctx.organizationId },
      "published",
    ),
    loadInjectionRules(
      { scope: "workspace", workspaceId: ctx.workspaceId },
      "published",
    ),
    loadSecretHosts(ctx.organizationId, ctx.workspaceId),
    loadConnectionProviders(ctx.organizationId, ctx.workspaceId),
    resolvePrincipalSet(ctx.workspaceId, ctx.organizationId),
    agentProfilesOf(
      ctx.workspaceId,
      ctx.organizationId,
      agents.map((a) => a.id),
    ),
    loadVaultPool(ctx.organizationId, ctx.workspaceId),
  ]);

  const allRows = [...orgRows, ...workspaceRows];
  const injectRows = [...orgInjectRows, ...workspaceInjectRows];
  const simRules: SimRule[] = allRows.map((row) =>
    toSimRule(row, secretHosts, connectionProviders),
  );
  const engineRules = simRules.map((s) => s.rule);
  const totalTools = def
    ? def.groups.reduce((n, g) => n + g.tools.length, 0)
    : 0;

  // The injection-relevant allow rules, prefiltered to THIS connection: a
  // connection target naming it, or an app+connectionScope pool grant covering
  // its provider at its level.
  const grantingRules = injectRows
    .filter((row) => !row.isDefault && row.action === "allow")
    .map((row) => ({
      row,
      grants: row.targets.some(
        (t) =>
          (t.kind === "connection" && t.appConnectionId === connectionId) ||
          (t.kind === "app" &&
            t.appProvider === connection.provider &&
            t.appConnectionScope === connectionLevel),
      ),
    }))
    .filter((r) => r.grants)
    .map(({ row }) => row);

  const entries: EffectiveAgentEntry[] = agents.map((agent) => {
    // Matched as the gateway matches it: with its vault profile.
    const principals = principalsForAgent(
      workspacePrincipals,
      profiles,
      agent.id,
    );
    // Every attachment is a rule (step 7: there is no all-mode "full pool"
    // status left) — the old per-agent grants became `equipment` rules, which
    // the injection load carries. There is no separate "assigned" source left
    // to distinguish. Never outside the vault: an agent reaches the vault's
    // own connections and the organization's shared with it, whatever a
    // rule names, as the gateway loads them.
    const reachable = vaultPool.connectionIds.has(connection.id);
    const refs: RuleRef[] = (reachable ? grantingRules : [])
      .filter((row) => injectionIdentityMatches(row.identities, principals))
      .map((row) => ({
        scope: row.scope === "organization" ? "organization" : "workspace",
        logicalId: row.logicalId,
        name: row.name,
      }));
    const credential: AgentCredentialStatus =
      refs.length > 0
        ? {
            status: "viaRule",
            provenance: toProvenance(refs, ctx.viewerSeesOrgRules),
          }
        : { status: "none" };

    let decisions: EffectiveAgentEntry["decisions"] = null;
    let toolStatus: ToolRollupStatus = "unknown";
    if (def) {
      // The deny-default carve's injectable predicate. An agent draws NOTHING
      // from the pool — its rules are the whole story (the injection set below
      // carries them) — matching the credential axis so the decisions rollup
      // can't contradict "Attached · via rule".
      const probe = buildInjectionProbe({
        agent,
        poolSecretHostPatterns: [],
        poolProviders: [],
        rules: injectRows,
        principals,
        secretHosts,
        connectionProviders,
        vault: vaultPool,
      });
      const { groups } = computeEffectiveGroups({
        def,
        simRules,
        engineRules,
        agentId: agent.id,
        principals,
        probe,
        viewerSeesOrgRules: ctx.viewerSeesOrgRules,
        secretIdsOn: grantedSecretIdsOn(injectRows, principals, secretHosts),
        // This endpoint is scoped to ONE connection — reflect it as the
        // winner, so per-account rules bind exactly as the gateway would and
        // the N-of-M decisions are per-connection-accurate.
        winningConnectionId: connectionId,
      });
      const tools = groups.flatMap((g) => g.tools);
      // The rollup status matches the credential dialog EXACTLY (the shared
      // `rollupToolStatus`) so the two surfaces can't disagree — all-approval
      // reads "limited" on both, not "usable" on one.
      toolStatus = rollupToolStatus(tools.map((t) => t.verdict));
      decisions = {
        allowedTools: tools.filter(
          (t) =>
            t.verdict === "allow" ||
            t.verdict === "approval" ||
            t.verdict === "unmanaged",
        ).length,
        totalTools,
        anyApproval: tools.some((t) => t.verdict === "approval"),
        anyRateLimit: tools.some((t) => t.rateLimit !== null),
      };
    }

    // The effective-access headline: no credential → can't use it; else the
    // shared per-tool rollup (a custom app with no catalog stays "unknown").
    const access: AgentAccessStatus =
      credential.status === "none" ? "none" : def ? toolStatus : "unknown";

    return {
      agentId: agent.id,
      name: agent.name,
      access,
      credential,
      decisions,
    };
  });

  return {
    connectionId: connection.id,
    provider: connection.provider,
    catalog: !!def,
    agents: entries,
  };
};
