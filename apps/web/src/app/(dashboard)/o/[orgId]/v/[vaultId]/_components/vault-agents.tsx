"use client";

import { agentsPath, vaultPath } from "@/lib/navigation";
import { AgentList } from "@/lib/screens/agents/agent-list";
import type { PickedVault } from "@/lib/screens/items/vault-picker";
import { ConnectAgentButton } from "@/lib/screens/your-agent/connect-agent-button";

export interface VaultAgentsProps {
  orgId: string;
  vault: PickedVault;
  /** `?q=`: the search, or "" for none. */
  q: string;
  /** `?cursor=`: the page of the list, or null for the first. */
  cursor: string | null;
}

/**
 * The Agents tab of a vault: the vault's agents, with Connect an agent
 * beside the search and in the empty list. The same Connect an agent as
 * Agents and Overview, set to this vault. Before the person's agent signs
 * in it is off, with a link to Agents, where the sign-in is.
 */
export const VaultAgents = ({ orgId, vault, q, cursor }: VaultAgentsProps) => {
  const connect = (
    <ConnectAgentButton vault={vault} signInHref={agentsPath(orgId)} />
  );
  return (
    <AgentList
      orgId={orgId}
      fixedVault={vault}
      place={{ vault: null, q, cursor }}
      hrefOf={(place) =>
        vaultPath(orgId, vault.id, "agents", {
          q: place.q,
          cursor: place.cursor,
        })
      }
      connect={connect}
      toolbarEnd={connect}
    />
  );
};
