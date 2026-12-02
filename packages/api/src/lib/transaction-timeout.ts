import { Prisma } from "@onecli/db";

/**
 * True when a database transaction ran out of time: it stayed open past its
 * limit, or no connection was free to start it in time. Prisma reports both
 * as `P2028`.
 *
 * The common cause is a write that waits for a lock another write holds. The
 * waiting write changed nothing, so the caller may send it again. Both error
 * handlers answer it with 503, never with the 500 of a real fault.
 */
export const isTransactionTimeout = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2028";

/** What a caller reads. It holds no text of the database's own error. */
export const BUSY_MESSAGE = "OneCLI is busy. Try again.";
