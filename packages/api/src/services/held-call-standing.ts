import { db } from "@onecli/db";
import { agentSessionsNotWorking } from "./agent-session-auth";
import { ServiceError } from "./errors";
import type { GatewayPendingApproval } from "./gateway-approvals";

/**
 * Whether a call the gateway holds for a person's answer may still be
 * answered. A held call belongs to the agent session that made it. Once
 * that session is over, or no longer has the service the call uses, nobody
 * may release the call: an approval would send it out with a credential
 * the session has lost.
 *
 * The gateway keeps its own guard: it lets such a call go within seconds,
 * and checks again where a call is released. This is the api's half, for
 * the time before the gateway has let go: such a call is never shown as
 * waiting, and an answer to it is refused before the gateway is asked.
 *
 * A session is judged by the rule its own token is (`agentSessionWorks`,
 * asked for all of them at once through `agentSessionsNotWorking`): ended, run out, its key revoked (which ends it), its starter gone or no
 * longer able to use the vault. A held call that names no session, or one
 * that is not on this vault in this organization, is treated as over.
 *
 * Over and paused are told apart as the session's own token is told
 * (`agentSessionTokenStanding`): over when it has ended or run out, paused
 * when it has not but does not work now. A paused session comes back, so
 * the answer does not call it over. A session whose starter's account is
 * gone has nobody to come back for: it is over.
 *
 * The paused words do not say the call was dropped, because here it may
 * not be yet: the gateway answers the agent's waiting call with
 * `session_paused` and removes its record at its next look (every 3
 * seconds). A session that works again before that look still has its
 * call waiting, and it can be answered.
 */

export type HeldCallStanding =
  | "stands"
  | "session_over"
  | "session_paused"
  | "service_removed";

export const SESSION_OVER =
  "This agent session is over, so its held call was dropped.";
export const SESSION_PAUSED =
  "This agent session is paused, so its held call cannot be answered.";
export const SERVICE_REMOVED =
  "This agent session no longer has this service, so its held call was dropped.";

/**
 * The service a held call uses, where the gateway names it: an app's tool
 * that asks. For any other call the gateway alone knows, and its own check
 * at release refuses a service the session lost.
 */
const serviceOf = (row: GatewayPendingApproval): string | null =>
  row.alwaysAllowTool?.serviceId ?? null;

/**
 * How each of these held calls of one vault stands at `now`, by its id.
 * Every read is fenced by the organization and the vault. The cost follows
 * the people who started the sessions, not the held calls: one read for
 * the sessions, then the batch check. Of a session's services only the
 * rows the held calls name are read, and its sources.
 */
export const heldCallStandings = async (
  scope: { organizationId: string; vaultId: string },
  rows: readonly GatewayPendingApproval[],
  now: Date = new Date(),
): Promise<Map<string, HeldCallStanding>> => {
  const { organizationId, vaultId } = scope;
  const sessionIds = [
    ...new Set(
      rows.flatMap((row) => (row.session?.id ? [row.session.id] : [])),
    ),
  ];
  const serviceIds = [...new Set(rows.flatMap((row) => serviceOf(row) ?? []))];
  const sessions =
    sessionIds.length === 0
      ? []
      : await db.agentSession.findMany({
          where: { id: { in: sessionIds }, organizationId, vaultId },
          select: {
            id: true,
            organizationId: true,
            vaultId: true,
            expiresAt: true,
            endedAt: true,
            startedByUserId: true,
            startedByIdentityId: true,
            access: {
              // With no service named by a held call, no row is needed.
              where:
                serviceIds.length === 0
                  ? { organizationId, secretId: { in: [] } }
                  : {
                      organizationId,
                      OR: [
                        { secretId: { in: serviceIds } },
                        { appConnectionId: { in: serviceIds } },
                        { externalSourceId: { not: null } },
                      ],
                    },
              select: {
                secretId: true,
                appConnectionId: true,
                externalSourceId: true,
              },
            },
          },
        });
  const stopped = await agentSessionsNotWorking(organizationId, sessions, now);
  const working = new Map<string, (typeof sessions)[number]>();
  const paused = new Set<string>();
  for (const session of sessions) {
    if (!stopped.has(session.id)) working.set(session.id, session);
    else if (
      session.startedByUserId !== null &&
      session.endedAt === null &&
      (session.expiresAt === null ||
        session.expiresAt.getTime() > now.getTime())
    ) {
      paused.add(session.id);
    }
  }

  const standings = new Map<string, HeldCallStanding>();
  for (const row of rows) {
    const session = row.session?.id ? working.get(row.session.id) : undefined;
    if (!session) {
      standings.set(
        row.id,
        row.session?.id && paused.has(row.session.id)
          ? "session_paused"
          : "session_over",
      );
      continue;
    }
    const serviceId = serviceOf(row);
    // A service drawn from a source the session has is not a row of its
    // own, so only a session with no source can be said to lack one.
    const removed =
      serviceId !== null &&
      !session.access.some(
        (access) =>
          access.secretId === serviceId ||
          access.appConnectionId === serviceId ||
          access.externalSourceId !== null,
      );
    standings.set(row.id, removed ? "service_removed" : "stands");
  }
  return standings;
};

/** Refuses an answer to a held call that no longer stands. */
export const assertHeldCallsStand = async (
  scope: { organizationId: string; vaultId: string },
  rows: readonly GatewayPendingApproval[],
  now: Date = new Date(),
): Promise<void> => {
  const standings = await heldCallStandings(scope, rows, now);
  for (const row of rows) {
    const standing = standings.get(row.id);
    if (standing === "service_removed") {
      throw new ServiceError("CONFLICT", SERVICE_REMOVED);
    }
    if (standing === "session_paused") {
      throw new ServiceError("CONFLICT", SESSION_PAUSED);
    }
    if (standing !== "stands") throw new ServiceError("CONFLICT", SESSION_OVER);
  }
};
