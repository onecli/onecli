import type { z } from "zod";
import type {
  AgentSessionRequest,
  approveSessionRequestBodySchema,
} from "@onecli/api/lib/openapi/agent-session-requests";
import { inOrganization } from "./in-organization";
import { SESSION_SERVICES_MAX } from "./v2-agent-sessions";
import { V2ApiError, v2Page, v2Post, type V2Page } from "./v2-client";
import type { Service } from "./v2-services";
import type { VaultSource } from "./v2-sources";
import type { Vault } from "./v2-vaults";

export type { AgentSessionRequest };

/**
 * The person's side of `/v2/agent-session-requests`: an agent with no
 * token asked for a session and showed a code. Look the code up, then
 * approve (which starts the session) or deny. The page that calls these
 * has no organization in its URL, so each call names the organization the
 * person picked (`inOrganization`, which refuses an empty one).
 *
 * The code always travels in the body. It is never put in a path or a
 * query, so it is in no address bar, history or access log. No answer here
 * holds a token: the agent collects its own.
 */

/** The most vaults one page of the API holds. */
export const REQUEST_VAULTS_LIMIT = 100;

/**
 * What an approval gives: the vault, and the fields a start takes
 * (services, sources, a name, one end).
 */
export type ApproveAgentSessionRequest = Omit<
  z.input<typeof approveSessionRequestBodySchema>,
  "userCode"
>;

export const verify = (
  userCode: string,
  organizationId: string,
): Promise<AgentSessionRequest> =>
  v2Post<AgentSessionRequest>(
    "/agent-session-requests/verify",
    { userCode },
    inOrganization(organizationId),
  );

/** Starts the session the agent asked for. The answer is the request,
 *  with no token. */
export const approve = (
  id: string,
  userCode: string,
  session: ApproveAgentSessionRequest,
  organizationId: string,
): Promise<AgentSessionRequest> =>
  v2Post<AgentSessionRequest>(
    `/agent-session-requests/${encodeURIComponent(id)}/approve`,
    { userCode, ...session },
    inOrganization(organizationId),
  );

export const deny = (
  id: string,
  userCode: string,
  organizationId: string,
): Promise<AgentSessionRequest> =>
  v2Post<AgentSessionRequest>(
    `/agent-session-requests/${encodeURIComponent(id)}/deny`,
    { userCode },
    inOrganization(organizationId),
  );

/** The vaults the person can use in one organization, to pick from. */
export const vaults = (organizationId: string): Promise<V2Page<Vault>> =>
  v2Page<Vault>(
    "/vaults",
    { limit: String(REQUEST_VAULTS_LIMIT) },
    inOrganization(organizationId),
  );

/** The most services one page of the API holds. */
const SERVICES_PAGE_LIMIT = 100;

/**
 * A vault's services, to tick from: every page, up to what one session
 * can be given. `truncated` says the vault holds more.
 */
export const services = async (
  vaultId: string,
  organizationId: string,
): Promise<{ services: Service[]; truncated: boolean }> => {
  const all: Service[] = [];
  let cursor: string | null = null;
  do {
    const page: V2Page<Service> = await v2Page<Service>(
      `/vaults/${encodeURIComponent(vaultId)}/services`,
      { cursor: cursor || undefined, limit: String(SERVICES_PAGE_LIMIT) },
      inOrganization(organizationId),
    );
    all.push(...page.data);
    cursor = page.nextCursor;
  } while (cursor !== null && all.length < SESSION_SERVICES_MAX);
  return {
    services: all.slice(0, SESSION_SERVICES_MAX),
    truncated: cursor !== null || all.length > SESSION_SERVICES_MAX,
  };
};

/** A vault's paired password managers in that organization, to tick
 *  from. One page: a vault has one pairing for each at most. */
export const sources = async (
  vaultId: string,
  organizationId: string,
): Promise<VaultSource[]> =>
  (
    await v2Page<VaultSource>(
      `/vaults/${encodeURIComponent(vaultId)}/sources`,
      {},
      inOrganization(organizationId),
    )
  ).data;

/** What to show for a refused call: the API's own words when it sent any. */
export const refusalText = (error: unknown): string =>
  error instanceof V2ApiError && error.code !== null
    ? error.message
    : "Something went wrong. Try again.";
