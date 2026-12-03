import { db } from "@onecli/db";
import {
  canHashCredentials,
  matchCredential,
  parseCredential,
} from "../lib/credentials";

/**
 * Checks a bearer token as an agent's own credential (`oc_agent_...`). Kept
 * apart from the service that makes one, so the route helper can load it
 * without loading the rest.
 *
 * `null` for every failure (another kind of token, unknown id, wrong
 * secret, stopped, expired, a row that does not hold together), so none can
 * be told apart. Looked up by the id inside the token, then the hash is
 * compared in constant time. An old token of an agent from before 3.0 is
 * not a credential of this kind and never checks out here.
 *
 * It only reads. The gateway is where a credential is used, so the gateway
 * records its use and moves its hash to a new pepper.
 */

/** An agent whose credential checked out. Everything it may reach. */
export interface AgentPrincipal {
  agentId: string;
  /** The id inside the credential. Safe to log. */
  credentialId: string;
  organizationId: string;
  /** The one vault the agent draws from. */
  vaultId: string;
  /** When the credential stops by itself. null: it does not. */
  expiresAt: Date | null;
}

export const authenticateAgentCredential = async (
  token: string,
  now: Date = new Date(),
): Promise<AgentPrincipal | null> => {
  const parsed = parseCredential(token);
  if (!parsed || parsed.kind !== "agent" || !canHashCredentials()) {
    return null;
  }
  const row = await db.agentCredential.findUnique({
    where: { tokenId: parsed.tokenId },
    select: {
      tokenId: true,
      organizationId: true,
      agentId: true,
      secretHash: true,
      expiresAt: true,
      revokedAt: true,
    },
  });
  if (!row) return null;
  if (!matchCredential(token, row.secretHash)) return null;
  if (row.revokedAt) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return null;

  // The agent, its vault and the vault's access record, each in the
  // credential's own organization. A row that points into another
  // organization finds nothing here.
  const organizationId = row.organizationId;
  const agent = await db.agent.findFirst({
    where: {
      id: row.agentId,
      workspace: { organizationId },
      profile: {
        organizationId,
        profile: { organizationId, vault: { organizationId } },
      },
    },
    select: {
      id: true,
      workspaceId: true,
      profile: {
        select: {
          profile: { select: { vault: { select: { vaultId: true } } } },
        },
      },
    },
  });
  const vaultId = agent?.profile?.profile.vault?.vaultId;
  // The agent's own vault and its access record's vault must be the same
  // one. Anything else is a broken row: refused.
  if (!agent || !vaultId || vaultId !== agent.workspaceId) return null;
  return {
    agentId: agent.id,
    credentialId: row.tokenId,
    organizationId,
    vaultId,
    expiresAt: row.expiresAt,
  };
};
