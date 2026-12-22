import type { SimRuleRow } from "../policy-simulate/load-rules";
import type { PrincipalSet } from "../policy-simulate/principal-set";
import type { SecretHostSet } from "../policy-simulate/secret-hosts";
import type { VaultPool } from "../policy-simulate/vault-pool";
import { hostMatches } from "../../lib/path-match";
import { providerHostMatches } from "../policy-translation/translate/app-catalog";

// The shared injection law for the 9.7b reflections — a faithful mirror of the
// gateway's `inject_select.rs` + `connect.rs` connect-time credential selection,
// so the "credential attached" and "hasInjections" signals across all three
// reflections agree with what the gateway would actually inject.

/**
 * `inject_select.rs::identity_matches`: injection requires an EXPLICIT identity
 * in the agent's principal set (an inherited user / group, or its vault
 * profile). Unlike the block/allow engine, where empty identities mean
 * "any", an EMPTY identity here NEVER matches (a credential must not inject
 * to every agent; also the orphan guard: a deleted agent's cascaded-empty
 * rule must not widen to "any"). A row naming one agent matches nobody.
 */
export const injectionIdentityMatches = (
  identities: SimRuleRow["identities"],
  principals: PrincipalSet,
): boolean =>
  identities.length > 0 &&
  identities.some((i) => {
    if (i.userId != null) return principals.userIds.includes(i.userId);
    if (i.groupId != null) return principals.groupIds.includes(i.groupId);
    if (i.profileId != null)
      return (
        principals.profileId !== undefined &&
        i.profileId === principals.profileId
      );
    // No principal (the DB one_principal CHECK makes this unreachable) — never
    // widen to "any".
    return false;
  });

/**
 * The targets of every rule that INJECTS for this agent: published, enabled,
 * non-default allow rules whose identity explicitly names it
 * (`inject_select.rs::collect`). The one place the row predicate lives for
 * the id-level selections below.
 */
const injectingTargets = function* (
  rules: SimRuleRow[],
  principals: PrincipalSet,
): Generator<SimRuleRow["targets"][number]> {
  for (const row of rules) {
    if (row.isDefault || row.action !== "allow") continue;
    if (!injectionIdentityMatches(row.identities, principals)) continue;
    yield* row.targets;
  }
};

/**
 * Which SECRETS a selective agent's published rules grant it: specific ids, plus
 * any whole-level grants (a `secretScope` target widens to that level's pool).
 * The id-level counterpart of `buildInjectionProbe`, for callers that need the
 * secrets themselves rather than a host predicate.
 *
 * Pure: the caller supplies the already-fenced rules, so a foreign id can only
 * come back if it was already in the caller's own scope.
 */
export const grantedSecretSelection = (
  rules: SimRuleRow[],
  principals: PrincipalSet,
): { ids: string[]; levels: Set<"workspace" | "organization"> } => {
  const ids = new Set<string>();
  const levels = new Set<"workspace" | "organization">();
  for (const t of injectingTargets(rules, principals)) {
    if (t.kind !== "secret") continue;
    if (t.secretId) ids.add(t.secretId);
    else if (t.secretScope === "workspace") levels.add("workspace");
    else if (t.secretScope === "organization") levels.add("organization");
  }
  return { ids: [...ids], levels };
};

/**
 * Build the host-match predicate for whether a credential would INJECT for an
 * agent + host (the deny-default carve's `hasInjections` input). The injectable
 * set is the union of:
 *  - the pool credentials (`poolSecretHostPatterns` / `poolProviders`, already
 *    loaded — the whole fenced pool for the agent-less BASELINE; empty for an
 *    agent, whose grants are the whole story since step 7);
 *  - for an AGENT, its published v2 RULE GRANTS (allow rules whose explicit
 *    identity matches): a `secret` target → its host (by id, or the level
 *    pool's hosts), a `connection` target → its provider, an `app` target WITH
 *    `connectionScope` → its provider (an app target WITHOUT one is
 *    block/allow only, never injection). Resolved through the already-fenced
 *    `secretHosts` / `connectionProviders` maps, so a foreign/deleted id
 *    contributes nothing (fail-closed).
 */
export const buildInjectionProbe = (params: {
  /** As an agent session on the vault. false: the baseline. */
  asSession: boolean;
  poolSecretHostPatterns: string[];
  poolProviders: string[];
  rules: SimRuleRow[];
  principals: PrincipalSet;
  secretHosts: SecretHostSet;
  connectionProviders: Map<string, string>;
  /** Set for an agent: never outside the vault, as the gateway loads its
   * credentials. Only the vault's own services and the organization's shared
   * with it count (`loadVaultPool`). */
  vault?: VaultPool;
}): ((host: string) => boolean) => {
  const secretPatterns = [...params.poolSecretHostPatterns];
  const providers = new Set(params.poolProviders);
  const vault = params.vault;
  const hostsOf = (ids: readonly string[]) =>
    ids.flatMap((id) => {
      const host = params.secretHosts.byId.get(id);
      return host === undefined ? [] : [host];
    });
  // An organization-level rule reaches only the shared services, as the
  // gateway's `within_vault` keeps them.
  const orgSecretHosts = vault
    ? hostsOf(vault.shared.secretIds)
    : params.secretHosts.orgHosts;
  const sharedProviders = new Set(
    vault
      ? vault.shared.connectionIds.flatMap((id) => {
          const provider = params.connectionProviders.get(id);
          return provider === undefined ? [] : [provider];
        })
      : [],
  );

  if (params.asSession) {
    for (const row of params.rules) {
      if (row.isDefault || row.action !== "allow") continue;
      if (!injectionIdentityMatches(row.identities, params.principals))
        continue;
      for (const t of row.targets) {
        if (t.kind === "secret") {
          if (t.secretId) {
            if (vault && !vault.secretIds.has(t.secretId)) continue;
            const host = params.secretHosts.byId.get(t.secretId);
            if (host !== undefined) secretPatterns.push(host);
          } else if (t.secretScope === "workspace") {
            secretPatterns.push(...params.secretHosts.workspaceHosts);
          } else if (t.secretScope === "organization") {
            secretPatterns.push(...orgSecretHosts);
          }
        } else if (t.kind === "connection") {
          if (t.appConnectionId) {
            if (vault && !vault.connectionIds.has(t.appConnectionId)) continue;
            const provider = params.connectionProviders.get(t.appConnectionId);
            if (provider !== undefined) providers.add(provider);
          }
        } else if (t.kind === "app") {
          if (
            t.appProvider &&
            (t.appConnectionScope === "workspace" ||
              (t.appConnectionScope === "organization" &&
                (!vault || sharedProviders.has(t.appProvider))))
          ) {
            // Provider-level: we fold the provider without checking that a live
            // connection of it exists, so a scope grant with zero connected
            // connections can over-report `hasInjections` (a tool the grant's
            // own tools don't cover would then read "block" via the deny-default
            // rather than "unmanaged"). This errs MORE restrictive — safe for a
            // read-only reflection — and is the documented injection-probe
            // approximation. In the common no-tool-narrowing case the grant also
            // permits the provider's hosts in the block/allow engine, so the
            // verdict is "allow" and `hasInjections` is moot.
            providers.add(t.appProvider);
          }
        }
      }
    }
  }

  const providerList = [...providers];
  return (host: string) =>
    secretPatterns.some((p) => hostMatches(host, p)) ||
    providerList.some((p) => providerHostMatches(host, p));
};

/**
 * The secrets an agent's rules name that inject on a host: what a request
 * there carries, by id. A service permission rule decides only for a secret a
 * request carries, so the reflections pass this as `injectedSecretIds`.
 * Specific ids only (a permission row always names its one key); resolved
 * through the already-fenced `secretHosts`, so a foreign id names nothing.
 */
export const grantedSecretIdsOn = (
  rules: SimRuleRow[],
  principals: PrincipalSet,
  secretHosts: SecretHostSet,
): ((host: string) => string[]) => {
  const { ids } = grantedSecretSelection(rules, principals);
  const known = ids.flatMap((id) => {
    const pattern = secretHosts.byId.get(id);
    return pattern === undefined ? [] : [{ id, pattern }];
  });
  return (host) =>
    known.filter((s) => hostMatches(host, s.pattern)).map((s) => s.id);
};
