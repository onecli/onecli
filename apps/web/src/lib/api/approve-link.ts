import type { z } from "zod";
import type { agentSessionSchema } from "@onecli/api/lib/openapi/agent-sessions";
import { inOrganization } from "./in-organization";
import { readInOrganization } from "./read-in-organization";
import { v2Get } from "./v2-client";

/**
 * The session read of the approve page (`/approve/<vaultId>/<sessionId>`).
 * It names the vault's organization in the call: the page's address names
 * none. The lookup makes it first (`sessionOrNull`), and the page shows
 * that answer. A later read uses the id the lookup answered, never the
 * address's.
 */

/** What the page says of the session that asks, and of its vault. */
export type ApproveSession = Pick<
  z.infer<typeof agentSessionSchema>,
  "id" | "vaultId" | "vault" | "name" | "kind" | "status" | "startedBy"
>;

const sessionUrl = (sessionId: string): string =>
  `/agent-sessions/${encodeURIComponent(sessionId)}`;

/** `GET /v2/agent-sessions/{id}` in one organization. */
export const session = (
  sessionId: string,
  organizationId: string,
): Promise<ApproveSession> =>
  v2Get<ApproveSession>(sessionUrl(sessionId), inOrganization(organizationId));

/** The same read for the lookup: null when the API will not answer. */
export const sessionOrNull = (
  sessionId: string,
  organizationId: string,
): Promise<ApproveSession | null> =>
  readInOrganization<ApproveSession>(sessionUrl(sessionId), organizationId);
