import type { Prisma } from "@onecli/db";

/**
 * One writer at a time for the computers a person holds in an organization,
 * until the transaction ends. A sign-in takes it before it reads which
 * computer names are free, so two sign-ins of one person cannot pick the
 * same name. A removal takes it before it reads the person's computers, so
 * a sign-in that crosses it either came first (its computer goes with the
 * rest) or runs after, when the person is no longer a member.
 *
 * Take it first in the transaction: a lock taken after a read does not
 * make that read wait.
 */
export const lockComputersOf = (
  tx: Prisma.TransactionClient,
  person: { organizationId: string; userId: string },
) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`computers:${person.organizationId}:${person.userId}`}, 0))`;
