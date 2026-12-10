import { db, type Prisma } from "@onecli/db";
import type { TenantScope } from "./tenant-scope";

/** The service a vault no longer has, by the table its row is in. */
export interface GoneService {
  table: "secret" | "connection";
  id: string;
}

/**
 * How many access requests a write closed, for that write's audit row
 * (`closedRequests`: a number, never an id or a name). The route makes
 * one, hands it to the write, and reads it when the write has committed.
 */
export interface ClosedRequests {
  count: number;
}

export const noRequestsClosedYet = (): ClosedRequests => ({ count: 0 });

/** Where the service is gone from. */
export interface GoneFrom {
  organizationId: string;
  /**
   * The vault that lost it. `null` only for a shared service that is
   * deleted: then every vault of the organization lost it.
   */
  vaultId: string | null;
}

/**
 * Takes the rows of services for a write that takes them away (`"leave"`)
 * or for an ask that is about to name one (`"ask"`). The two exclude each
 * other, so they never cross: an ask that came first has committed its
 * request before the close looks for it, and an ask that came second
 * reads the service again, after the write, and finds it gone. Readers,
 * and rows that point at a service, do not wait for either.
 */
export const lockServiceRows = async (
  tx: Prisma.TransactionClient,
  table: GoneService["table"],
  ids: readonly string[],
  as: "leave" | "ask",
): Promise<void> => {
  if (ids.length === 0) return;
  const wanted = [...ids];
  // A deleted service has nothing to hold: its write is over, and an ask
  // that reads it again finds it gone. In the order of the ids, so two
  // writes that take several never wait for each other in a ring.
  if (table === "secret") {
    await (as === "leave"
      ? tx.$queryRaw`SELECT id FROM secrets WHERE id = ANY(${wanted}) AND deleted_at IS NULL ORDER BY id FOR NO KEY UPDATE`
      : tx.$queryRaw`SELECT id FROM secrets WHERE id = ANY(${wanted}) AND deleted_at IS NULL ORDER BY id FOR SHARE`);
    return;
  }
  await (as === "leave"
    ? tx.$queryRaw`SELECT id FROM app_connections WHERE id = ANY(${wanted}) AND deleted_at IS NULL ORDER BY id FOR NO KEY UPDATE`
    : tx.$queryRaw`SELECT id FROM app_connections WHERE id = ANY(${wanted}) AND deleted_at IS NULL ORDER BY id FOR SHARE`);
};

/**
 * Closes the access requests that still wait for a service its vault no
 * longer has: deleted, moved to another vault, or no longer shared with
 * this one. Nobody could allow such a request (the service is not found),
 * so it would sit in the waiting list until its 24 hours ran out.
 *
 * Runs in the transaction that takes the service away, so a request never
 * waits for a service that is gone. The rows are found by the organization
 * and the vault in this statement's own `WHERE`, never by the service
 * alone. Only `pending` rows change: `expired`, decided now, by nobody.
 * A restore does not bring a request back. The agent asks again.
 *
 * Answers how many requests it closed.
 */
export const expireServiceRequestsInTx = async (
  tx: Prisma.TransactionClient,
  from: GoneFrom,
  service: GoneService,
  now: Date = new Date(),
): Promise<number> => {
  // First, so no ask is between its read of the service and its insert
  // while the requests are looked for (see `lockServiceRows`).
  await lockServiceRows(tx, service.table, [service.id], "leave");
  const { count } = await tx.accessRequest.updateMany({
    where: {
      organizationId: from.organizationId,
      ...(from.vaultId === null ? {} : { vaultId: from.vaultId }),
      status: "pending",
      ...(service.table === "secret"
        ? { secretId: service.id }
        : { appConnectionId: service.id }),
    },
    data: { status: "expired", decidedAt: now },
  });
  return count;
};

/**
 * Closes the access requests that still wait for a connection matching
 * `where`, for a delete that takes many connections at once.
 *
 * The requests are found by the caller's own scope in this statement's
 * `WHERE` (the organization, or the vault where the scope names no
 * organization), never by the connection alone. Only `pending` rows
 * change: `expired`, decided now, by nobody.
 *
 * Answers how many requests it closed.
 */
export const expireConnectionRequestsInTx = async (
  tx: Prisma.TransactionClient,
  scope: TenantScope,
  where: Prisma.AppConnectionWhereInput,
  now: Date = new Date(),
): Promise<number> => {
  if (!scope.organizationId && !scope.workspaceId) {
    throw new Error("TenantScope must have workspaceId or organizationId");
  }
  const taken = await tx.appConnection.findMany({
    where: { AND: [where, { deletedAt: null }] },
    select: { id: true },
  });
  await lockServiceRows(
    tx,
    "connection",
    taken.map((row) => row.id),
    "leave",
  );
  const { count } = await tx.accessRequest.updateMany({
    where: {
      ...(scope.organizationId
        ? { organizationId: scope.organizationId }
        : { vaultId: scope.workspaceId }),
      status: "pending",
      appConnection: { is: where },
    },
    data: { status: "expired", decidedAt: now },
  });
  return count;
};

/**
 * Deletes the connections that match `where` and, in the same
 * transaction, closes the access requests that still wait for one of
 * them. For the deletes that do not go through `deleteConnection`: an
 * app's settings removed, replaced or turned off. The request's link to
 * its connection is `SetNull`, so without this a request would wait 24
 * hours for a service that is gone. Answers how many requests it closed.
 */
export const deleteConnectionsAndExpireRequests = async (
  scope: TenantScope,
  where: Prisma.AppConnectionWhereInput,
): Promise<number> =>
  db.$transaction(async (tx) => {
    const closed = await expireConnectionRequestsInTx(tx, scope, where);
    await tx.appConnection.deleteMany({ where });
    return closed;
  });
