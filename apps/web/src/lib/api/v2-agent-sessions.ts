import type { z } from "zod";
import type {
  agentSessionSchema,
  agentSessionSummarySchema,
  changeAgentSessionBodySchema,
  startAgentSessionBodySchema,
  startedAgentSessionSchema,
} from "@onecli/api/lib/openapi/agent-sessions";
import { inOrganization } from "./in-organization";
import {
  v2Delete,
  v2Get,
  v2Page,
  v2Patch,
  v2Post,
  v2Put,
  type V2Page,
} from "./v2-client";

/**
 * `/v2/agent-sessions`: the sessions on the vaults the person can use. A
 * session is what an agent runs with: some of a vault's services, until a
 * time. Only the start call answers a token, once. No read has a field
 * for one.
 */

/** A session as the list shows it: the same as one read of it. */
export type AgentSessionSummary = z.infer<typeof agentSessionSummarySchema>;
/** A session with the services it may use, by name. */
export type AgentSession = z.infer<typeof agentSessionSchema>;
/** Who started a session, and how. */
export type AgentSessionStartedBy = AgentSessionSummary["startedBy"];
/** The part of it that names them: all a request of the session carries. */
export type SessionStarter = Pick<
  AgentSessionStartedBy,
  "person" | "identity" | "mcpApp"
>;
/** The answer of a start: the session, and its token, once. */
export type StartedAgentSession = z.infer<typeof startedAgentSessionSchema>;
export type StartAgentSession = z.input<typeof startAgentSessionBodySchema>;
export type ChangeAgentSession = z.input<typeof changeAgentSessionBodySchema>;
/** How a session's end is said in a body: exactly one of the three. */
export type AgentSessionEnd = Pick<
  ChangeAgentSession,
  "expiresIn" | "expiresAt" | "noExpiry"
>;

/** The two halves of the list: sessions whose token works, and the rest. */
export const SESSION_LIST_STATES = ["live", "ended"] as const;
export type SessionListState = (typeof SESSION_LIST_STATES)[number];

/** The page size the list asks for: the API's own default. */
export const SESSIONS_PAGE_SIZE = 50;

/**
 * The most services one session can be given by id at its start: the
 * API's own limit on `services`. Every picker gathers up to this many,
 * whichever page it is on.
 */
export const SESSION_SERVICES_MAX = 500;

/** The longest `q` that `GET /v2/agent-sessions` takes. */
export const SESSION_SEARCH_MAX = 100;

export interface AgentSessionListQuery {
  /** Only the sessions on this vault. Unset or null: every vault the
   *  person can use. */
  vaultId?: string | null;
  /** Only the sessions that list this service. */
  serviceId?: string | null;
  /** Only the sessions this identity started. */
  identityId?: string | null;
  /** Unset: live and ended both. */
  status?: SessionListState | null;
  /** Only sessions whose name contains this. Empty: all of them. */
  q?: string;
  /** The previous page's `nextCursor`. */
  cursor?: string | null;
  /** Fewer rows than a page, for a check that needs the newest only. */
  limit?: number;
}

const sessionUrl = (id: string) => `/agent-sessions/${encodeURIComponent(id)}`;
const serviceUrl = (id: string, serviceId: string) =>
  `${sessionUrl(id)}/services/${encodeURIComponent(serviceId)}`;

/** One page of sessions, newest first. */
export const list = ({
  vaultId,
  serviceId,
  identityId,
  status,
  q,
  cursor,
  limit = SESSIONS_PAGE_SIZE,
}: AgentSessionListQuery): Promise<V2Page<AgentSessionSummary>> =>
  v2Page<AgentSessionSummary>("/agent-sessions", {
    vault: vaultId || undefined,
    service: serviceId || undefined,
    identity: identityId || undefined,
    status: status || undefined,
    q: q || undefined,
    cursor: cursor || undefined,
    limit: String(limit),
  });

export const get = (id: string): Promise<AgentSession> =>
  v2Get<AgentSession>(sessionUrl(id));

/**
 * Starts a session. No `Idempotency-Key` is sent: the API refuses one on
 * this call, so that no copy of the answer (which holds the token) is
 * stored.
 */
export const start = (body: StartAgentSession): Promise<StartedAgentSession> =>
  v2Post<StartedAgentSession>("/agent-sessions", body);

/** A new name, a new end, or both (`PATCH /v2/agent-sessions/{id}`). */
export const change = (
  id: string,
  body: ChangeAgentSession,
): Promise<AgentSession> => v2Patch<AgentSession>(sessionUrl(id), body);

/** Ends a session: its token stops at once (204). */
export const end = (id: string): Promise<void> => v2Delete(sessionUrl(id));

/** Lets a live session use one more service of its vault, or a source.
 *  `organizationId`: for a page whose address names no organization (the
 *  one a connect ends on). Left out: the screen's own. */
export const addService = (
  id: string,
  serviceId: string,
  organizationId?: string,
): Promise<void> =>
  v2Put<void>(
    serviceUrl(id, serviceId),
    undefined,
    organizationId === undefined ? undefined : inOrganization(organizationId),
  );

/** Takes a service away from a live session. */
export const removeService = (id: string, serviceId: string): Promise<void> =>
  v2Delete(serviceUrl(id, serviceId));
