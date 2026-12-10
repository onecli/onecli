import { db, type Prisma } from "@onecli/db";
import { getServiceLinkHooks } from "../providers/hooks/service-link-hooks";
import { grantedSecretSelection } from "./policy-reflect/injection";
import { loadInjectionRules } from "./policy-simulate/load-rules";
import {
  credentialPoolWhere,
  principalsForVault,
  resolvePrincipalSet,
  vaultProfileOf,
} from "./policy-simulate/principal-set";

/**
 * Which secrets an agent may actually be handed — the gateway's own selection,
 * reproduced.
 *
 * Its own module rather than a corner of `llm-credential-service`: it is the
 * one reproduction of the gateway's secret selection, and every reader that
 * asks "which secrets will this agent get" reads it here.
 *
 * The rule that matters is that nothing else may re-derive this. A second
 * opinion about what will inject produces an agent the dashboard calls ready
 * and the gateway 401s.
 */

/**
 * A `where` selecting exactly the secrets this agent can be handed: the
 * org+workspace fenced pool NARROWED to what its published rules grant —
 * specific secret ids plus any whole-level grants. An agent with no grants
 * selects NOTHING, the same fail-closed answer the gateway gives.
 *
 * The pool is ANDed in rather than trusted away: the gateway selects by fetching
 * the org/workspace-fenced pool and RETAINING the named ids (`connect.rs`), so a
 * rule naming a foreign secret contributes nothing. Fencing only the RULES would
 * not fence their target ids — write-time validation is a write-path invariant,
 * not a query fence, and these rows were materialized by the retired bridge
 * rather than through it.
 */
export const injectableSecretWhere = async (
  workspaceId: string,
  organizationId: string,
): Promise<Prisma.SecretWhereInput> => {
  const [workspacePrincipals, profileId, orgRules, workspaceRules] =
    await Promise.all([
      resolvePrincipalSet(workspaceId, organizationId),
      vaultProfileOf(workspaceId, organizationId),
      loadInjectionRules(
        { scope: "organization", organizationId },
        "published",
      ),
      loadInjectionRules({ scope: "workspace", workspaceId }, "published"),
    ]);
  const principals = principalsForVault(workspacePrincipals, profileId);
  const granted = grantedSecretSelection(
    [...orgRules, ...workspaceRules],
    principals,
  );

  // Never outside the vault: an agent draws from its vault's own secrets
  // and the organization secrets shared with the vault, as the gateway
  // does. Read with `db`: no caller runs inside a transaction.
  const linkedIds = await getServiceLinkHooks().linkedServiceIds(db, {
    organizationId,
    vaultId: workspaceId,
    table: "secret",
  });
  const pool = credentialPoolWhere(workspaceId, organizationId, linkedIds);
  // Level grants match the secret's own `scope` column, which is what the
  // gateway compares (`selection.secret_scopes.contains(&s.scope)`).
  const arms: Prisma.SecretWhereInput[] = [];
  if (granted.ids.length > 0) arms.push({ id: { in: granted.ids } });
  if (granted.levels.has("workspace")) arms.push({ scope: "workspace" });
  if (granted.levels.has("organization")) arms.push({ scope: "organization" });
  // No grants → match nothing, never the pool.
  if (arms.length === 0) return { id: { in: [] } };
  return { AND: [pool, { OR: arms }] };
};
