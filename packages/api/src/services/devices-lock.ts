import type { Prisma } from "@onecli/db";

/**
 * One writer at a time for the devices a person holds in an organization,
 * until the transaction ends. A sign-in takes it before it reads which
 * device names are free and which device it signs in again, so two
 * sign-ins of one person cannot pick the same name or both replace one
 * device's key. A removal takes it before it reads the person's devices,
 * so a sign-in that crosses it either came first (its device goes with
 * the rest) or runs after, when the person is no longer a member.
 *
 * Take it first in the transaction: a lock taken after a read does not
 * make that read wait.
 */
export const lockDevicesOf = (
  tx: Prisma.TransactionClient,
  person: { organizationId: string; userId: string },
) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`devices:${person.organizationId}:${person.userId}`}, 0))`;
