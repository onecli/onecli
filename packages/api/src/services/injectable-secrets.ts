import { db, type Prisma } from "@onecli/db";
import { getItemLinkHooks } from "../providers/hooks/item-link-hooks";
import { grantedSecretSelection } from "./policy-reflect/injection";
import { loadInjectionRules } from "./policy-simulate/load-rules";
import {
  agentProfilesOf,
  credentialPoolWhere,
  principalsForAgent,
  resolvePrincipalSet,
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
  agent: { id: string },
  workspaceId: string,
  organizationId: string,
): Promise<Prisma.SecretWhereInput> => {
  const [workspacePrincipals, profiles, orgRules, workspaceRules] =
    await Promise.all([
      resolvePrincipalSet(workspaceId, organizationId),
      agentProfilesOf(workspaceId, organizationId, [agent.id]),
      loadInjectionRules(
        { scope: "organization", organizationId },
        "published",
      ),
      loadInjectionRules({ scope: "workspace", workspaceId }, "published"),
    ]);
  const principals = principalsForAgent(
    workspacePrincipals,
    profiles,
    agent.id,
  );
  const granted = grantedSecretSelection(
    [...orgRules, ...workspaceRules],
    principals,
  );

  // Never outside the vault: an agent draws from its vault's own secrets
  // and the organization secrets shared with the vault, as the gateway
  // does. Read with `db`: no caller runs inside a transaction.
  const linkedIds = await getItemLinkHooks().linkedItemIds(db, {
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

/**
 * Which secret wins when several of a type are reachable. The gateway keeps
 * ONE credential per LLM provider type, workspace over organization
 * (`one_credential_per_llm_provider` in `secret_inject.rs`), so the WORKSPACE
 * one is what actually gets injected. Descending `scope` orders "workspace" >
 * "organization", reproducing that; an unordered `findFirst` returns whichever
 * row Postgres reaches first, which can hand the container an org secret's
 * auth mode while the gateway injects the workspace's.
 *
 * The order must be TOTAL, because two keys of one type at the same scope
 * are a real state: the id breaks the tie exactly as the gateway's
 * `llm_rank` does, so the auth mode the container is told and the key the
 * gateway injects are the same key's. Ids are lowercase UUIDs, so byte
 * order and the database collation agree.
 */
const SCOPE_PRECEDENCE: Prisma.SecretOrderByWithRelationInput[] = [
  { scope: "desc" },
  { id: "asc" },
];

/** Pick the secret of `type` this agent would actually be handed: the injectable
 * set, narrowed to the type, resolved in the gateway's precedence order. Both
 * LLM lookups go through here so the ordering can't drift between them. */
export const findInjectableSecretOfType = async <S extends Prisma.SecretSelect>(
  where: Prisma.SecretWhereInput,
  type: string,
  select: S,
) =>
  db.secret.findFirst({
    where: { deletedAt: null, AND: [where, { type }] },
    select,
    orderBy: SCOPE_PRECEDENCE,
  });
