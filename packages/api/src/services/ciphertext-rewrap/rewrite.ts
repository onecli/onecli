import { db, Prisma } from "@onecli/db";
import { storedFormat } from "../../lib/ciphertext-format";
import { ciphertextOwner } from "../../lib/ciphertext-owners";
import type { CryptoService } from "../../lib/crypto-types";
import { tryRefreshLock } from "./refresh-lock";
import {
  cellIsOn,
  ownedBy,
  sqlOf,
  type RewrapCell,
  type StoredRow,
} from "./rows";

/**
 * The rewrite of ONE stored value into the current format.
 *
 * The value is opened with its old format, sealed again for its owner,
 * opened once more to prove the new value gives the same text, and only
 * then written. The write names the organization and the old value: it
 * changes the row only if the row still belongs to that organization and
 * still holds exactly what was read. So a row a person changed meanwhile
 * is left alone, and nothing is ever written for another organization.
 * Inside a JSON column only the one field is compared and set, so a write
 * to another field in between is kept.
 *
 * What happened to the row is the whole answer. No value, no key and no
 * error text leaves this function: an error from the key backend could
 * name what it failed on.
 */
export const ROW_OUTCOMES = [
  /**
   * The row now holds the same value in the current format, under the
   * current key.
   */
  "rewritten",
  /**
   * Already in the current format, under the current key. Nothing was
   * opened or written.
   */
  "current",
  /** The row changed, or left the organization, after it was read. */
  "skipped",
  /** The gateway is refreshing this connection right now. Kept. */
  "busy",
  /**
   * A value this backend has no key for: a 3-part value where there is
   * no local key, a 4-part value where there is no key service, or a v2
   * value under a key id this server does not hold (a key removed before
   * its values were moved). No run on this backend can rewrite it. Kept.
   */
  "no-key-here",
  /** The old value did not open, or the new one failed its check. Kept. */
  "failed",
  /** Not a format this build knows. Kept. */
  "unknown",
  /** An old value in a cell this run was not told to rewrite. Kept. */
  "off-by-setting",
  /** An old value in a cell this version only counts. Kept. */
  "count-only",
] as const;

export type RowOutcome = (typeof ROW_OUTCOMES)[number];

/** Which old formats the running key backend can open. */
export interface OldFormatKeys {
  /** The 3-part format: needs the local key. */
  readonly local: boolean;
  /** The 4-part format: needs the key service. */
  readonly envelope: boolean;
}

/** The backend sealed a value in an old format: the pass must not run. */
export class OldWriteFormatError extends Error {
  constructor() {
    super(
      "the key backend wrote a value in the format from before v2. " +
        "The re-encrypt pass only writes the current format.",
    );
    this.name = "OldWriteFormatError";
  }
}

/**
 * How long the transaction that holds a refresh lock may last. A slow key
 * backend cannot hold the lock longer: the database ends the transaction,
 * which frees the lock, and the row keeps its old value. Well under the 20
 * seconds a gateway refresh waits for the same lock
 * (`REFRESH_LOCK_WAIT` in `apps/gateway/crates/context`).
 */
export const REFRESH_LOCK_BOUND_MS = 10_000;

/** What one run needs to rewrite a row. */
export interface RewriteContext {
  readonly crypto: CryptoService;
  readonly keys: OldFormatKeys;
  /** The tables this run was told to rewrite beyond the default ones. */
  readonly include: ReadonlySet<string>;
  /** For tests: a shorter bound than `REFRESH_LOCK_BOUND_MS`. */
  readonly lockBoundMs?: number;
}

type Writer = Prisma.TransactionClient | typeof db;

/**
 * A v2 value: current when it names the key new values are sealed under,
 * kept when this server has no key for its id, else `null`: under an
 * older key this server holds, so the pass rewrites it under the current
 * one. A backend that cannot name its
 * current key calls every v2 value current, as before key rotation.
 */
const v2Outcome = (keyId: string, crypto: CryptoService): RowOutcome | null => {
  const current = crypto.currentKeyId?.();
  if (current === undefined || keyId === current) return "current";
  if (current === null || !crypto.opensKeyId?.(keyId)) return "no-key-here";
  return null;
};

/**
 * What the pass does with a value, told from its text, the backend and the
 * run's settings alone. Nothing is opened. `null` means: an old value this
 * run will try to rewrite.
 */
export const outcomeWithoutOpening = (
  cell: RewrapCell,
  stored: string,
  context: Pick<RewriteContext, "crypto" | "keys" | "include">,
): RowOutcome | null => {
  const parsed = storedFormat(stored);
  const found = parsed.format;
  if (parsed.format === "v2") {
    const verdict = v2Outcome(parsed.keyId, context.crypto);
    if (verdict) return verdict;
  }
  if (found === "unknown") return "unknown";
  if (found === "v1-local" && !context.keys.local) return "no-key-here";
  if (found === "v1-envelope" && !context.keys.envelope) return "no-key-here";
  if (cell.countOnly) return "count-only";
  if (!cellIsOn(cell, context.include)) return "off-by-setting";
  return null;
};

/**
 * Open, seal for the owner, and open the new value to compare. Null when
 * any step fails: the row then keeps what it has.
 */
const sealVerified = async (
  crypto: CryptoService,
  cell: RewrapCell,
  organizationId: string,
  row: StoredRow,
): Promise<string | null> => {
  const owner = ciphertextOwner(cell.owner, organizationId, row.id);
  let plain: string;
  try {
    plain = await crypto.decrypt(row.stored, owner);
  } catch {
    return null;
  }
  let sealed: string;
  try {
    sealed = await crypto.encrypt(plain, owner);
  } catch {
    return null;
  }
  const written = storedFormat(sealed);
  if (written.format !== "v2") throw new OldWriteFormatError();
  // Never write a value that is not under the current key: a run must
  // move every value it rewrites to the key new values use.
  const current = crypto.currentKeyId?.();
  if (typeof current === "string" && written.keyId !== current) return null;
  // Never write a value that was not opened first, for the owner it is for.
  try {
    if ((await crypto.decrypt(sealed, owner)) !== plain) return null;
  } catch {
    return null;
  }
  return sealed;
};

/** The write: only over the value that was read, only in its organization. */
const writeSealed = async (
  writer: Writer,
  cell: RewrapCell,
  organizationId: string,
  row: StoredRow,
  sealed: string,
): Promise<RowOutcome> => {
  const { table, value, assign } = sqlOf(cell);
  // `updated_at` is left as it is: no person changed this row.
  const written = await writer.$executeRaw(Prisma.sql`
    UPDATE ${table} t
    SET ${assign(sealed)}
    WHERE t.id = ${row.id}
      AND ${value} = ${row.stored}
      AND ${ownedBy(cell, organizationId)}`);
  return written === 1 ? "rewritten" : "skipped";
};

/**
 * The rewrite of a row the gateway may be refreshing: one short
 * transaction that takes the gateway's lock without waiting, reads the row
 * again, and seals, checks and writes while it holds the lock.
 *
 * The key backend is called inside this transaction. The plan keeps such
 * calls out of transactions, a rule made for the data move, whose
 * transaction locks many rows. This one holds an advisory lock on one
 * connection and no row lock until its single update, and it is bounded.
 */
const rewriteUnderRefreshLock = async (
  context: RewriteContext,
  cell: RewrapCell,
  organizationId: string,
  row: StoredRow,
): Promise<RowOutcome> => {
  const { table, value } = sqlOf(cell);
  try {
    return await db.$transaction(
      async (tx) => {
        if (!(await tryRefreshLock(tx, row.id))) return "busy";
        const [fresh] = await tx.$queryRaw<{ stored: string | null }[]>(
          Prisma.sql`
            SELECT ${value} AS stored
            FROM ${table} t
            WHERE t.id = ${row.id} AND ${ownedBy(cell, organizationId)}`,
        );
        if (!fresh?.stored) return "skipped";
        const current = { id: row.id, stored: fresh.stored };
        const decided = outcomeWithoutOpening(cell, current.stored, context);
        if (decided) return decided;
        const sealed = await sealVerified(
          context.crypto,
          cell,
          organizationId,
          current,
        );
        if (!sealed) return "failed";
        return writeSealed(tx, cell, organizationId, current, sealed);
      },
      { timeout: context.lockBoundMs ?? REFRESH_LOCK_BOUND_MS },
    );
  } catch (error) {
    // The transaction ran past its bound and was ended: nothing written.
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2028"
    ) {
      return "failed";
    }
    throw error;
  }
};

export const rewriteRow = async (
  context: RewriteContext,
  cell: RewrapCell,
  organizationId: string,
  row: StoredRow,
): Promise<RowOutcome> => {
  const decided = outcomeWithoutOpening(cell, row.stored, context);
  if (decided) return decided;
  if (cell.refreshLock) {
    return rewriteUnderRefreshLock(context, cell, organizationId, row);
  }
  const sealed = await sealVerified(context.crypto, cell, organizationId, row);
  if (!sealed) return "failed";
  return writeSealed(db, cell, organizationId, row, sealed);
};
