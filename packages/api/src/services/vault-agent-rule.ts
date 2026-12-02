import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { ServiceError } from "./errors";
import { assertVaultAccess } from "./vault-service";
import type { VaultCaller } from "./vault-service";

/**
 * The one place that says whether an agent may connect to a vault. The
 * connect token routes and `POST /v2/agents` both ask here and nowhere
 * else, so a new kind of vault that takes no agents is one line in
 * `takesAgents` below.
 */

/**
 * Why a vault with no access record refuses agents and permissions: the
 * 3.0 data move has not reached it. Said the same way everywhere.
 */
export const VAULT_NOT_MOVED =
  "This vault is from before 3.0 and has not been moved yet. Make a new vault to connect a new agent.";

/** A vault an agent may connect to, with the access record its agents share. */
export interface AgentVault {
  vaultId: string;
  organizationId: string;
  /** The vault's hidden access record. A new agent is attached to it. */
  profileId: string;
}

const linkSelect = {
  vaultId: true,
  organizationId: true,
  profileId: true,
} satisfies Prisma.AccessProfileVaultSelect;

type VaultLink = Prisma.AccessProfileVaultGetPayload<{
  select: typeof linkSelect;
}>;

/**
 * The rule itself. Today every vault that has its access record takes
 * agents. A vault with no record cannot hold one: its agents would reach
 * nothing.
 */
const takesAgents = (link: VaultLink | null): link is VaultLink =>
  link !== null;

/**
 * The vault, when an agent may connect to it. `NOT_FOUND` when the vault
 * is not in this organization, `CONFLICT` when it is but takes no agents.
 * Fenced by the organization in the query itself.
 */
export const requireAgentVault = async (
  organizationId: string,
  vaultId: string,
  client: Prisma.TransactionClient = db,
): Promise<AgentVault> => {
  const vault = await client.workspace.findFirst({
    where: { id: vaultId, organizationId },
    select: { id: true },
  });
  if (!vault) throw new ServiceError("NOT_FOUND", "Vault not found.");
  const link = await client.accessProfileVault.findFirst({
    where: { vaultId, organizationId },
    select: linkSelect,
  });
  if (!takesAgents(link)) {
    throw new ServiceError("CONFLICT", VAULT_NOT_MOVED);
  }
  return link;
};

/**
 * Checks a person may use a vault, for the routes that connect agents. A
 * vault they cannot use answers `NOT_FOUND`, the same as one in another
 * organization, so neither can be told from a vault that does not exist.
 */
export const assertVaultUsableForAgents = async (
  caller: VaultCaller,
  vaultId: string,
): Promise<void> => {
  try {
    await assertVaultAccess(caller, vaultId);
  } catch (err) {
    if (err instanceof ServiceError && err.code === "FORBIDDEN") {
      throw new ServiceError("NOT_FOUND", "Vault not found.");
    }
    throw err;
  }
};
