import type { z } from "zod";
import type { agentSessionSchema } from "@onecli/api/lib/openapi/agent-sessions";
import type { serviceSchema } from "@onecli/api/lib/openapi/services";
import { readInOrganization } from "./read-in-organization";

/** What the end of a connect says of the agent session whose link opened
 *  it, and the services that session may use already. */
export type ConnectSession = Pick<
  z.infer<typeof agentSessionSchema>,
  "id" | "vaultId" | "name" | "status" | "startedBy" | "services"
>;

/** What one service is: the app it is an account of, its name (for an app,
 *  the account's), its vault, whether it is on, and what agents may do with
 *  it. */
export type ConnectedAccount = Pick<
  z.infer<typeof serviceSchema>,
  "id" | "vaultId" | "kind" | "app" | "name" | "enabled" | "permissionSummary"
>;

/** `GET /v2/agent-sessions/{id}`. */
export const connectSessionOrNull = (
  sessionId: string,
  organizationId: string,
): Promise<ConnectSession | null> =>
  readInOrganization<ConnectSession>(
    `/agent-sessions/${encodeURIComponent(sessionId)}`,
    organizationId,
  );

/** `GET /v2/services/{id}`. */
export const connectedAccountOrNull = (
  serviceId: string,
  organizationId: string,
): Promise<ConnectedAccount | null> =>
  readInOrganization<ConnectedAccount>(
    `/services/${encodeURIComponent(serviceId)}`,
    organizationId,
  );
