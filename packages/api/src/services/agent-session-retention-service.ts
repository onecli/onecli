import { db } from "@onecli/db";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { logger } from "../lib/logger";
import { endSessionInTx } from "./agent-session-end";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  writeSystemAuditRowOrThrow,
} from "./audit-service";

/**
 * The daily clean-up of agent sessions and their access requests.
 *
 * - An agent session that ended or ran out more than SESSION_RETENTION_DAYS ago is
 *   deleted. What hangs on it goes with it: its access rows and its access
 *   requests cascade, and a demo sandbox that named it is set to null. Its
 *   request log and credit rows stay: they hold the session's id without a
 *   foreign key, as records.
 * - A session that is not over and has no starter (the account that
 *   started it is gone) is ended, with an audit row. Every path that
 *   deletes a person ends their sessions itself. This is for a row some
 *   other path left: its token works for nobody, it can never come back,
 *   and it would hold a place in the vault's limit until it ran out.
 * - An access request nobody answered before its `expiresAt` (24 hours after
 *   it was made) is closed: `pending` becomes `expired`.
 *
 * Every write is a batch of at most BATCH rows, chosen by id and written
 * with the rule in the `WHERE` again, so two runs at once (two api-server
 * replicas) never count a row twice and a row that changed in between is
 * left alone.
 */

/** Days an ended or run-out session is kept before the job deletes it. */
export const SESSION_RETENTION_DAYS = 30;

/** Rows one write touches at most. A test passes a smaller number. */
const BATCH = 500;

const DAY_MS = 24 * 60 * 60 * 1000;

export interface AgentSessionRetentionRun {
  /** Sessions deleted because they ended before the line. */
  endedDeleted: number;
  /** Sessions deleted because they ran out before the line. */
  expiredDeleted: number;
  /** Access requests closed because nobody answered in time. */
  requestsClosed: number;
  /** Sessions ended because the account that started them is gone. */
  starterlessEnded: number;
}

/** The audit row's `systemActor` when the clean-up ended a session. */
export const RETENTION_SYSTEM_ACTOR = "agent-session-retention";

/**
 * Ends every session that is not over at `now` and has no starter: no
 * person and no identity. A session an identity started names no person
 * and is not one of these. Each in its own transaction with its audit
 * row: no row, no end. One made after `now` is left for the next run.
 * Read a batch at a time by id.
 */
export const endStarterlessSessions = async (
  now: Date = new Date(),
  batch: number = BATCH,
): Promise<number> => {
  let ended = 0;
  let after: string | undefined;
  const vaultIds = new Set<string>();
  for (;;) {
    const page = await db.agentSession.findMany({
      where: {
        startedByUserId: null,
        startedByIdentityId: null,
        endedAt: null,
        createdAt: { lte: now },
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: "asc" },
      select: { id: true, organizationId: true, vaultId: true, name: true },
      take: batch,
    });
    for (const session of page) {
      const { id, organizationId, vaultId, name } = session;
      try {
        const done = await db.$transaction(async (tx) => {
          // Asked again in the write: a row another run ended is left.
          if (!(await endSessionInTx(tx, session, null, now))) return false;
          await writeSystemAuditRowOrThrow(
            tx,
            {
              organizationId,
              workspaceId: vaultId,
              action: AUDIT_ACTIONS.DELETE,
              resource: AUDIT_RESOURCES.AGENT_SESSION,
              status: AUDIT_STATUS.SUCCESS,
              source: AUDIT_SOURCE.API,
              metadata: {
                sessionId: id,
                name,
                vaultId,
                by: "retention",
                reason: "starter_gone",
              },
            },
            RETENTION_SYSTEM_ACTOR,
          );
          return true;
        });
        if (done) {
          ended += 1;
          vaultIds.add(vaultId);
        }
      } catch (err) {
        // An organization with nobody to name in the row: left as it is.
        logger.warn(
          { err, sessionId: id, organizationId },
          "retention: a session with no starter was not ended",
        );
      }
    }
    if (page.length < batch) break;
    after = page[page.length - 1]?.id;
  }
  await Promise.all(
    [...vaultIds].map((workspaceId) => flushGatewayCache({ workspaceId })),
  );
  return ended;
};

/**
 * Deletes, a batch at a time, the sessions `stopped` selects. `stopped` is
 * one of the two ways a session is over, each on its own column and read on
 * its own, so an index on that column serves it:
 * `agent_sessions_ended_at_idx` for the ended and
 * `agent_sessions_expires_at_idx` for the run out.
 */
const deleteStoppedSessions = async (
  stopped: { endedAt: { lt: Date } } | { expiresAt: { lt: Date } },
  batch: number,
): Promise<number> => {
  let deleted = 0;
  for (;;) {
    const page = await db.agentSession.findMany({
      where: stopped,
      select: { id: true },
      take: batch,
    });
    if (page.length === 0) return deleted;
    const { count } = await db.agentSession.deleteMany({
      where: { id: { in: page.map((row) => row.id) }, ...stopped },
    });
    deleted += count;
    // Fewer than a batch: nothing is left. A full batch another run deleted
    // first counts zero here, and the next read finds what is left.
    if (page.length < batch) return deleted;
  }
};

/**
 * Deletes every agent session that ended, or ran out, more than
 * SESSION_RETENTION_DAYS before `now`.
 */
export const deleteOldAgentSessions = async (
  now: Date = new Date(),
  batch: number = BATCH,
): Promise<{ endedDeleted: number; expiredDeleted: number }> => {
  const cutoff = new Date(now.getTime() - SESSION_RETENTION_DAYS * DAY_MS);
  const endedDeleted = await deleteStoppedSessions(
    { endedAt: { lt: cutoff } },
    batch,
  );
  const expiredDeleted = await deleteStoppedSessions(
    { expiresAt: { lt: cutoff } },
    batch,
  );
  return { endedDeleted, expiredDeleted };
};

/** Closes every pending access request whose time to answer is over. */
export const closeUnansweredAccessRequests = async (
  now: Date = new Date(),
  batch: number = BATCH,
): Promise<number> => {
  const unanswered = { status: "pending", expiresAt: { lte: now } };
  let closed = 0;
  for (;;) {
    const page = await db.accessRequest.findMany({
      where: unanswered,
      select: { id: true },
      take: batch,
    });
    if (page.length === 0) return closed;
    const { count } = await db.accessRequest.updateMany({
      where: { id: { in: page.map((row) => row.id) }, ...unanswered },
      data: { status: "expired" },
    });
    closed += count;
    if (page.length < batch) return closed;
  }
};

/**
 * One run of the daily clean-up. Requests are closed first: a request on a
 * session about to be deleted goes with the session either way.
 */
export const runAgentSessionRetention = async (
  now: Date = new Date(),
  batch: number = BATCH,
): Promise<AgentSessionRetentionRun> => {
  const requestsClosed = await closeUnansweredAccessRequests(now, batch);
  const { endedDeleted, expiredDeleted } = await deleteOldAgentSessions(
    now,
    batch,
  );
  const starterlessEnded = await endStarterlessSessions(now, batch);
  return { endedDeleted, expiredDeleted, requestsClosed, starterlessEnded };
};

/**
 * The daily clean-up, started once by the api-server: shortly after boot,
 * then every 24 hours. Timers are unref'd so they never hold the process.
 * The same shape as `startServiceRetention`. The log line holds counts
 * only.
 */
export const startAgentSessionRetention = (): (() => void) => {
  const run = () =>
    runAgentSessionRetention()
      .then((counts) => {
        if (
          counts.endedDeleted > 0 ||
          counts.expiredDeleted > 0 ||
          counts.requestsClosed > 0 ||
          counts.starterlessEnded > 0
        )
          logger.info(
            counts,
            "retention: old agent sessions deleted, unanswered access requests closed, sessions with no starter ended",
          );
      })
      .catch((err: unknown) =>
        logger.error({ err }, "retention: the agent session clean-up failed"),
      );
  const first = setTimeout(run, 120_000);
  first.unref();
  const interval = setInterval(run, DAY_MS);
  interval.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
};
