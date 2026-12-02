import { db } from "@onecli/db";
import { agentGateway, agentProxyUrlFor } from "../lib/agent-gateway";
import type { AgentGateway } from "../lib/agent-gateway";
import type { AgentPrincipal } from "./agent-auth";
import { ServiceError } from "./errors";
import { readUsableItems } from "./item-service";
import type {
  ItemKind,
  ItemPosition,
  ItemState,
  ItemWithPermissions,
} from "./item-service";
import { TOOL_CLASSES } from "./permission-service";
import type { ItemPermissions, ToolClass } from "./permission-service";

/**
 * What an agent may read about itself with its own credential: who it is,
 * and the items it may use with what each allows. Those are the items of
 * its one vault and the organization items shared with that vault.
 *
 * Every read here takes the organization and the vault from the checked
 * credential (`AgentPrincipal`) and from nowhere else. Nothing a caller
 * sends picks a vault or an agent. Never a value: the item read loads no
 * value column (`item-service.ts`), and nothing here adds one.
 */

/** The name the agent's credential goes by in the example call. */
export const AGENT_CREDENTIAL_VARIABLE = "ONECLI_AGENT_CREDENTIAL";

export interface AgentSelf {
  id: string;
  name: string;
  vault: { id: string; name: string };
  runtime: string | null;
  provider: string | null;
  expiresAt: Date | null;
  gateway: AgentGateway;
}

const gone = () => new ServiceError("NOT_FOUND", "This agent is gone.");

/**
 * The agent with its vault, in one read fenced by the credential's vault
 * and organization. An agent that is not on that vault, or a vault that is
 * not in that organization, finds nothing.
 */
export const getAgentSelf = async (
  principal: AgentPrincipal,
): Promise<AgentSelf> => {
  const { agentId, organizationId, vaultId } = principal;
  const agent = await db.agent.findFirst({
    where: {
      id: agentId,
      workspaceId: vaultId,
      workspace: { organizationId },
    },
    select: {
      id: true,
      name: true,
      runtime: true,
      provider: true,
      workspace: { select: { id: true, name: true, slug: true } },
    },
  });
  if (!agent) throw gone();
  const vault = agent.workspace;
  return {
    id: agent.id,
    name: agent.name,
    // A vault with no name of its own goes by its slug, then its id, as the
    // vault reads show it.
    vault: { id: vault.id, name: vault.name ?? vault.slug ?? vault.id },
    runtime: agent.runtime,
    provider: agent.provider,
    expiresAt: principal.expiresAt,
    gateway: agentGateway(),
  };
};

export type AgentItemState = "working" | "needs_reconnecting" | "expired";

/** Every state, for the answer's schema. */
export const AGENT_ITEM_STATES: [
  AgentItemState,
  AgentItemState,
  AgentItemState,
] = ["working", "needs_reconnecting", "expired"];

export interface AgentItem {
  id: string;
  kind: ItemKind;
  name: string;
  service: string | null;
  hosts: string[];
  /** What the agent may do with the item. Empty: nothing. */
  allows: ToolClass[];
  /** Some of what it allows waits for a person's approval. */
  needsApproval: boolean;
  state: AgentItemState;
  /** A call through the gateway. null: the item names no single host. */
  example: string | null;
  createdAt: Date;
}

/** An item that is not ready must be connected again before it works. */
const stateOf = (state: ItemState): AgentItemState =>
  state === "ready" ? "working" : "needs_reconnecting";

/**
 * What the vault's permissions let an agent do with one item. `allow` and
 * `ask` both count as usable, and `ask` sets `needsApproval`. A permission
 * that is not set, or is `never`, allows nothing here.
 */
export const allowsOf = (
  permissions: ItemPermissions,
): { allows: ToolClass[]; needsApproval: boolean } => {
  if (permissions.tools.length === 0) {
    const usable = permissions.item === "allow" || permissions.item === "ask";
    return {
      allows: usable ? [...TOOL_CLASSES] : [],
      needsApproval: permissions.item === "ask",
    };
  }
  const usable = permissions.tools.filter(
    (t) => t.level === "allow" || t.level === "ask",
  );
  return {
    allows: TOOL_CLASSES.filter((cls) => usable.some((t) => t.class === cls)),
    needsApproval: usable.some((t) => t.level === "ask"),
  };
};

/** A plain host name, with an optional port. Never a pattern. */
const PLAIN_HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/i;

/**
 * A ready call to the item's first plain host, through the gateway as a
 * proxy. The credential is named by its variable and never written out.
 * null when no host of the item is a single plain host.
 */
export const exampleFor = (
  hosts: string[],
  gateway: AgentGateway,
): string | null => {
  const host = hosts.find((h) => PLAIN_HOST.test(h));
  if (!host) return null;
  return `curl --proxy "${agentProxyUrlFor(gateway, AGENT_CREDENTIAL_VARIABLE)}" https://${host}/`;
};

const toAgentItem = (
  item: ItemWithPermissions,
  gateway: AgentGateway,
): AgentItem => ({
  id: item.view.id,
  kind: item.view.kind,
  name: item.view.name,
  service: item.view.service,
  hosts: item.view.hosts,
  ...allowsOf(item.permissions),
  state: stateOf(item.view.state),
  example: exampleFor(item.view.hosts, gateway),
  createdAt: item.view.createdAt,
});

/**
 * What the agent may use, newest first, `take` at most: the items of its
 * own vault, and the organization items shared with that vault.
 */
export const listAgentItems = async (
  principal: AgentPrincipal,
  page: { after: ItemPosition | null; take: number },
): Promise<AgentItem[]> => {
  const items = await readUsableItems(
    principal.organizationId,
    principal.vaultId,
    page,
  );
  const gateway = agentGateway();
  return items.map((item) => toAgentItem(item, gateway));
};
