import type { Prisma } from "@onecli/db";
import { logger } from "../lib/logger";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  writeSystemAuditRows,
} from "./audit-service";

const log = logger.child({ component: "agent-session-end" });

/**
 * Ending agent sessions. One session: `endSessionInTx`, the one write
 * for it, whoever ends it. Many, with what started them: a key that is
 * revoked, a member who is removed, an account that is deleted, an
 * identity that is deleted. Each runs inside the transaction that does the
 * other thing, so nothing a person, a key or an identity started outlives
 * it. Kept apart from the session
 * service, so the key and account code load only this.
 *
 * Each of the many answers the vaults that had a session ended, for the
 * caller to tell the gateway after its commit, and writes one audit row
 * for each session it ended, in the same transaction (`recordEnded`).
 */

/**
 * Ends one session at `now`, named with its organization and its vault.
 * `endedByUserId` is the person who ended it, null when nobody did (the
 * session itself, or a clean-up). True when this call ended it, false
 * when it was ended already or is not there: the caller writes its audit
 * row, and tells the gateway after its commit, only on true.
 */
export const endSessionInTx = async (
  tx: Prisma.TransactionClient,
  session: { id: string; organizationId: string; vaultId: string },
  endedByUserId: string | null,
  now: Date,
): Promise<boolean> => {
  const { id, organizationId, vaultId } = session;
  const { count } = await tx.agentSession.updateMany({
    where: { id, organizationId, vaultId, endedAt: null },
    data: { endedAt: now, ...(endedByUserId ? { endedByUserId } : {}) },
  });
  return count > 0;
};

/** The service these rows name as their writer. */
export const SESSION_END_SYSTEM_ACTOR = "agent-session-end";

/** What ended a session that nobody ended by hand. */
export type SessionEndReason =
  | "key_revoked"
  | "member_removed"
  | "account_deleted"
  | "identity_deleted"
  | "device_signed_out"
  | "auth_key_revoked"
  | "mcp_app_turned_off"
  | "mcp_code_reused";

interface EndedSession {
  id: string;
  name: string;
  organizationId: string;
  vaultId: string;
  startedByKeyId: string | null;
  startedByIdentityId: string | null;
  startedByAuthKeyId: string | null;
}

/**
 * The audit rows of sessions ended with something else: one system row a
 * session, in the shape the daily clean-up writes, so a person who asks
 * why a session stopped finds a row on it. Ids and names only: never a
 * token, and no person. One statement an organization, however many
 * sessions.
 */
const recordEnded = async (
  tx: Prisma.TransactionClient,
  ended: readonly EndedSession[],
  reason: SessionEndReason,
): Promise<void> => {
  const byOrganization = new Map<string, EndedSession[]>();
  for (const session of ended) {
    byOrganization.set(session.organizationId, [
      ...(byOrganization.get(session.organizationId) ?? []),
      session,
    ]);
  }
  for (const [organizationId, sessions] of byOrganization) {
    const written = await writeSystemAuditRows(
      tx,
      {
        organizationId,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.AGENT_SESSION,
        status: AUDIT_STATUS.SUCCESS,
        source: AUDIT_SOURCE.API,
      },
      sessions.map((session) => ({
        workspaceId: session.vaultId,
        metadata: {
          sessionId: session.id,
          name: session.name,
          vaultId: session.vaultId,
          by: "system",
          reason,
          ...(reason === "key_revoked" && session.startedByKeyId
            ? { keyId: session.startedByKeyId }
            : {}),
          ...(session.startedByIdentityId
            ? { identityId: session.startedByIdentityId }
            : {}),
          ...(reason === "auth_key_revoked" && session.startedByAuthKeyId
            ? { authKeyId: session.startedByAuthKeyId }
            : {}),
        },
      })),
      SESSION_END_SYSTEM_ACTOR,
    );
    if (written !== sessions.length) {
      log.warn(
        { organizationId, reason, sessions: sessions.length, written },
        "sessions ended with fewer audit rows than sessions",
      );
    }
  }
};

/**
 * Ends every session `where` selects that is not ended, in one statement,
 * and writes their audit rows in this transaction. Answers the sessions
 * this call ended.
 */
const endWhere = async (
  tx: Prisma.TransactionClient,
  where: Prisma.AgentSessionWhereInput,
  now: Date,
  reason: SessionEndReason,
): Promise<EndedSession[]> => {
  const ended = await tx.agentSession.updateManyAndReturn({
    where: { ...where, endedAt: null },
    data: { endedAt: now },
    select: {
      id: true,
      name: true,
      organizationId: true,
      vaultId: true,
      startedByKeyId: true,
      startedByIdentityId: true,
      startedByAuthKeyId: true,
    },
  });
  if (ended.length > 0) await recordEnded(tx, ended, reason);
  return ended;
};

const vaultsOf = (ended: readonly EndedSession[]): string[] => [
  ...new Set(ended.map((session) => session.vaultId)),
];

/**
 * Turns off every key `where` selects that is still on, and ends the
 * sessions each one started, in this transaction. The ONE write that turns
 * a key off: a person's own revoke, a demotion, a departure and a deleted
 * vault all come here, so none can turn a key off and leave its sessions
 * running. Each session is ended inside its key's own organization.
 *
 * Answers how many keys were turned off, the vaults that had a session
 * ended (for the caller to tell the gateway after its commit) and how many
 * sessions ended.
 *
 * A deleted vault comes here too. Its own sessions are deleted with it
 * before this runs, and their audit rows with the vault's, so they get no
 * row: only a session the key started on another vault is ended here.
 */
export const turnOffKeysInTx = async (
  tx: Prisma.TransactionClient,
  where: Prisma.ManagingKeyWhereInput,
  now: Date,
): Promise<{
  count: number;
  endedSessionVaultIds: string[];
  endedSessionCount: number;
}> => {
  const keys = await tx.managingKey.findMany({
    where: { ...where, revokedAt: null },
    select: { id: true, organizationId: true },
  });
  if (keys.length === 0) {
    return { count: 0, endedSessionVaultIds: [], endedSessionCount: 0 };
  }
  const { count } = await tx.managingKey.updateMany({
    where: { id: { in: keys.map((key) => key.id) }, revokedAt: null },
    data: { revokedAt: now },
  });
  const byOrganization = new Map<string, string[]>();
  for (const key of keys) {
    byOrganization.set(key.organizationId, [
      ...(byOrganization.get(key.organizationId) ?? []),
      key.id,
    ]);
  }
  const ended: EndedSession[] = [];
  for (const [organizationId, keyIds] of byOrganization) {
    ended.push(
      ...(await endWhere(
        tx,
        { organizationId, startedByKeyId: { in: keyIds } },
        now,
        "key_revoked",
      )),
    );
  }
  return {
    count,
    endedSessionVaultIds: vaultsOf(ended),
    endedSessionCount: ended.length,
  };
};

/**
 * Ends every session a person started in one organization: they were
 * removed from it or left it. A removal is not a suspension, so nothing
 * brings these back. Answers the vaults that had a session ended.
 */
export const endSessionsOfUserInOrgInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string,
  now: Date,
): Promise<string[]> =>
  vaultsOf(
    await endWhere(
      tx,
      { organizationId, startedByUserId: userId },
      now,
      "member_removed",
    ),
  );

/**
 * Ends every session a person started, in every organization: their
 * account is deleted. Answers the vaults that had a session ended.
 */
export const endSessionsOfUserInTx = async (
  tx: Prisma.TransactionClient,
  userId: string,
  now: Date,
): Promise<string[]> =>
  vaultsOf(
    await endWhere(tx, { startedByUserId: userId }, now, "account_deleted"),
  );

/** The vaults that had a session ended, and how many sessions ended. */
export interface EndedSessions {
  /** For the caller to tell the gateway after its commit. */
  endedSessionVaultIds: string[];
  endedSessionCount: number;
}

const tallyOf = (ended: readonly EndedSession[]): EndedSessions => ({
  endedSessionVaultIds: vaultsOf(ended),
  endedSessionCount: ended.length,
});

/**
 * Ends every session these identities of one organization started: they
 * were deleted, a device was signed out, or their person left. A pause never comes here: a paused
 * identity's sessions wait and work again.
 */
export const endSessionsOfIdentitiesInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  identityIds: readonly string[],
  now: Date,
  reason: Extract<
    SessionEndReason,
    "identity_deleted" | "member_removed" | "device_signed_out"
  >,
): Promise<EndedSessions> =>
  tallyOf(
    identityIds.length === 0
      ? []
      : await endWhere(
          tx,
          { organizationId, startedByIdentityId: { in: [...identityIds] } },
          now,
          reason,
        ),
  );

/**
 * Ends the sessions one auth key of an identity started. Only when the
 * person who revokes the key asks for it: an auth key's end by itself
 * never ends a session. The identity is named too: its sessions are found
 * by their own index, then narrowed to the key.
 */
export const endSessionsOfAuthKeyInTx = async (
  tx: Prisma.TransactionClient,
  authKey: { id: string; identityId: string; organizationId: string },
  now: Date,
): Promise<EndedSessions> =>
  tallyOf(
    await endWhere(
      tx,
      {
        organizationId: authKey.organizationId,
        startedByIdentityId: authKey.identityId,
        startedByAuthKeyId: authKey.id,
      },
      now,
      "auth_key_revoked",
    ),
  );

/**
 * Ends these sessions of one organization, each started by a chat app over
 * MCP: an admin turned the app off, or its sign-in code was used a second
 * time, which only a copy of the code can do.
 */
export const endMcpSessionsInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  sessionIds: readonly string[],
  now: Date,
  reason: Extract<SessionEndReason, "mcp_app_turned_off" | "mcp_code_reused">,
): Promise<EndedSessions> =>
  tallyOf(
    sessionIds.length === 0
      ? []
      : await endWhere(
          tx,
          { organizationId, startedVia: "mcp", id: { in: [...sessionIds] } },
          now,
          reason,
        ),
  );
