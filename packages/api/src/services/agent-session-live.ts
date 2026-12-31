import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";

/**
 * Which agent sessions are live. In its own file so the services that only
 * count live sessions (vaults, counts, limits) do not load the session
 * service, which reads vaults itself.
 */

/**
 * A session that is not over at `now`: not ended and not expired. A paused
 * session is in. "Live" here is the list's `status=live`, which holds both.
 */
export const liveSessionWhere = (now: Date): Prisma.AgentSessionWhereInput => ({
  endedAt: null,
  OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
});

/**
 * The names of the sessions with these ids that are on these vaults: what
 * usage and the held calls show for a session id. A session deleted since,
 * or one on another vault, is absent. Activity also shows who started it:
 * `sessionLabelsIn`.
 */
export const sessionNamesIn = async (
  organizationId: string,
  vaultIds: readonly string[],
  sessionIds: Iterable<string | null>,
): Promise<Map<string, string>> => {
  const ids = [
    ...new Set([...sessionIds].filter((id): id is string => id !== null)),
  ];
  if (ids.length === 0) return new Map();
  const rows = await db.agentSession.findMany({
    where: { id: { in: ids }, organizationId, vaultId: { in: [...vaultIds] } },
    select: { id: true, name: true },
  });
  return new Map(rows.map((row) => [row.id, row.name]));
};
