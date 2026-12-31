import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { mcpAppOffMessage } from "../lib/mcp-app-off-message";
import { MCP_APP_IDS, mcpAppName, mcpAppOf, type McpAppId } from "../mcp/apps";
import { endMcpSessionsInTx } from "./agent-session-end";
import { liveSessionWhere } from "./agent-session-live";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "./audit-service";
import { ServiceError } from "./errors";

/**
 * Which chat apps may connect to an organization's vaults over MCP: one
 * switch an app (`mcp/apps.ts`), kept as the list of the apps that are off
 * (`organizations.mcp_apps_off`). The known apps start on, `other` off.
 *
 * Turning an app off ends the sessions it started in the organization, in
 * the same transaction, so a connection never outlives its switch.
 */

export interface McpAppSwitch {
  id: McpAppId;
  name: string;
  allowed: boolean;
}

const switchOf = (appId: McpAppId, off: readonly string[]): McpAppSwitch => ({
  id: appId,
  name: mcpAppName(appId),
  allowed: !off.includes(appId),
});

const organizationNotFound = () =>
  new ServiceError("NOT_FOUND", "Organization not found.");

/** Every app with its switch, the known apps first. */
export const listMcpApps = async (
  organizationId: string,
): Promise<McpAppSwitch[]> => {
  const organization = await db.organization.findUnique({
    where: { id: organizationId },
    select: { mcpAppsOff: true },
  });
  if (!organization) throw organizationNotFound();
  return MCP_APP_IDS.map((appId) => switchOf(appId, organization.mcpAppsOff));
};

/** The reason a refusal carries when the organization has the app off. */
export const MCP_APP_OFF_ISSUE = "mcp_app_off";

/**
 * Refuses when the organization has the app turned off. Holds the
 * organization's row until the transaction ends, so a sign-in that is being
 * finished and a switch being turned off cannot cross: one waits for the
 * other, and then either the sign-in sees the app off or the switch ends
 * the session the sign-in made.
 */
export const holdMcpAppAllowedInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  appId: McpAppId,
): Promise<void> => {
  await tx.$queryRaw`
    SELECT id FROM organizations WHERE id = ${organizationId} FOR SHARE`;
  const organization = await tx.organization.findUnique({
    where: { id: organizationId },
    select: { mcpAppsOff: true },
  });
  if (!organization) throw organizationNotFound();
  if (organization.mcpAppsOff.includes(appId)) {
    const message = mcpAppOffMessage({ id: appId, name: mcpAppName(appId) });
    throw new ServiceError("FORBIDDEN", message, [
      { field: "app", issue: MCP_APP_OFF_ISSUE, message },
    ]);
  }
};

/** The live sessions of an organization that the app started. */
const liveSessionsOfApp = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  appId: McpAppId,
  now: Date,
): Promise<string[]> => {
  const sessions = await tx.agentSession.findMany({
    where: { organizationId, startedVia: "mcp", ...liveSessionWhere(now) },
    select: { id: true, startedByMcpClient: true },
  });
  return sessions
    .filter(
      (session) =>
        session.startedByMcpClient !== null &&
        mcpAppOf(session.startedByMcpClient) === appId,
    )
    .map((session) => session.id);
};

/** An app's switch after a change. */
export interface McpAppSwitchChange extends McpAppSwitch {
  /** Sessions the app had started that this change ended. */
  endedSessionCount: number;
}

/**
 * Turns one app on or off for the organization. Off ends the app's live
 * sessions there. A switch already as asked changes nothing and writes no
 * audit row.
 *
 * The organization's row is held the way its own update holds it (`FOR NO
 * KEY UPDATE`): enough to wait for a sign-in that is being finished, and
 * no more. `FOR UPDATE` would also stop every write that names the
 * organization, and a session being ended at the same moment (its row,
 * then its audit row) would wait for this while this waits for it.
 */
export const setMcpAppAllowed = async (
  admin: { organizationId: string; userId: string; userEmail: string },
  appId: McpAppId,
  allowed: boolean,
  now: Date = new Date(),
): Promise<McpAppSwitchChange> => {
  const { organizationId } = admin;
  const { change } = await withAuditTx(
    async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM organizations WHERE id = ${organizationId} FOR NO KEY UPDATE`;
      const organization = await tx.organization.findUnique({
        where: { id: organizationId },
        select: { mcpAppsOff: true },
      });
      if (!organization) throw organizationNotFound();
      const off = organization.mcpAppsOff;
      if (off.includes(appId) === !allowed) {
        return {
          changed: false,
          change: { ...switchOf(appId, off), endedSessionCount: 0 },
        };
      }
      const next = allowed
        ? off.filter((app) => app !== appId)
        : [...off, appId];
      await tx.organization.update({
        where: { id: organizationId },
        data: { mcpAppsOff: next },
      });
      const ended = allowed
        ? 0
        : (
            await endMcpSessionsInTx(
              tx,
              organizationId,
              await liveSessionsOfApp(tx, organizationId, appId, now),
              now,
              "mcp_app_turned_off",
            )
          ).endedSessionCount;
      return {
        changed: true,
        change: { ...switchOf(appId, next), endedSessionCount: ended },
      };
    },
    ({ changed, change }) =>
      changed
        ? {
            organizationId,
            userId: admin.userId,
            userEmail: admin.userEmail,
            action: AUDIT_ACTIONS.UPDATE,
            resource: AUDIT_RESOURCES.ORGANIZATION,
            source: AUDIT_SOURCE.API,
            metadata: {
              organizationId,
              mcpApp: appId,
              allowed,
              endedSessionCount: change.endedSessionCount,
            },
          }
        : null,
  );
  return change;
};
