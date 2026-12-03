import type { z } from "zod";
import type { agentSchema } from "@onecli/api/lib/openapi/agents";
import { v2Delete, v2Get, v2Page, v2Patch, type V2Page } from "./v2-client";

/**
 * `/v2/agents` for the 3.0 screens: the agents on the vaults the person can
 * use. No answer here has a field for an agent's credential: only the
 * connect call returns one, and no screen makes that call.
 *
 * `agents.ts` beside this file is the old `/v1/agents`.
 */
export type ConnectedAgent = z.infer<typeof agentSchema>;

/** The page size the list asks for: the API's own default. */
export const AGENTS_PAGE_SIZE = 50;

/** The longest `q` that `GET /v2/agents` takes. */
export const AGENT_SEARCH_MAX = 100;

export interface AgentListQuery {
  /** Only the agents on this vault. Unset or null: every vault the
   *  person can use. */
  vaultId?: string | null;
  /** Only agents whose name contains this. Empty: all of them. */
  q?: string;
  /** The previous page's `nextCursor`. */
  cursor?: string | null;
  /** Fewer rows than a page, for a check that needs the newest only. */
  limit?: number;
}

const agentUrl = (id: string) => `/agents/${encodeURIComponent(id)}`;

/** One page of agents, newest first: one vault's, or every vault's. */
export const list = ({
  vaultId,
  q,
  cursor,
  limit = AGENTS_PAGE_SIZE,
}: AgentListQuery): Promise<V2Page<ConnectedAgent>> =>
  v2Page<ConnectedAgent>("/agents", {
    vault: vaultId || undefined,
    q: q || undefined,
    cursor: cursor || undefined,
    limit: String(limit),
  });

/**
 * The newest agents the person made since `since`, on any vault they can
 * use (`GET /v2/agents?createdBy=me&since=`). The "agent connected" banner
 * reads it.
 */
export const listMine = ({
  since,
  limit,
}: {
  since: string;
  limit: number;
}): Promise<V2Page<ConnectedAgent>> =>
  v2Page<ConnectedAgent>("/agents", {
    createdBy: "me",
    since,
    limit: String(limit),
  });

export const get = (id: string): Promise<ConnectedAgent> =>
  v2Get<ConnectedAgent>(agentUrl(id));

/** `PATCH /v2/agents/{id}` with `{ name }`. */
export const rename = (id: string, name: string): Promise<ConnectedAgent> =>
  v2Patch<ConnectedAgent>(agentUrl(id), { name });

/** `DELETE /v2/agents/{id}`: the agent's credential stops at once (204). */
export const disconnect = (id: string): Promise<void> => v2Delete(agentUrl(id));
