import { db, Prisma } from "@onecli/db";
import type { SessionUser } from "../providers/types";

/**
 * A session's user row: read by its email, made, or written with this
 * sign-in. Its sign-in identity (`externalAuthId`) is written only when the
 * row is made or re-pointed, and a re-point runs under a row lock. Whether a
 * session may take a row that names another identity is the caller's
 * decision (the build's identity policy, `IdentityDecider`). Both session
 * syncs use it: `GET /v1/auth/session` and the dashboard's server-side
 * session (`apps/web` `lib/server/resolve-user.ts`).
 */

/** A user row as an identity decision reads it. */
export interface ExistingIdentity {
  id: string;
  email: string;
  externalAuthId: string;
}

export type IdentityDecision = "link" | "reject";

/**
 * The decision on the row itself, made with the row locked inside the
 * re-point's transaction. Its reads and its audit row go through `tx`, so
 * the audit row commits with the write or not at all.
 */
export type RowIdentityDecision = (
  existing: ExistingIdentity,
  tx: Prisma.TransactionClient,
) => IdentityDecision | Promise<IdentityDecision>;

/**
 * May this session take a row that names another identity? Asked in two
 * steps. The decider runs first, before the row is locked: what depends on
 * the session alone is read there (through `db`, on its own connection), so
 * the lock is never held while it waits for one. The decision it answers
 * then runs on the locked row.
 */
export type IdentityDecider = (
  session: SessionUser,
) => RowIdentityDecision | Promise<RowIdentityDecision>;

/** Extra columns the build writes with each sign-in (create and update). */
export type SessionAttributes = Record<string, unknown>;

/** What one sync wrote, or "conflict": the decider refused the identity. */
export type SessionUserSync =
  | {
      user: { id: string; email: string; name: string | null; createdAt: Date };
      /** The person had no row when this sync began. */
      firstSignIn: boolean;
      /** This sync's write made the row. */
      madeRow: boolean;
    }
  | "conflict";

const readUserRow = (email: string) =>
  db.user.findUnique({
    where: { email },
    select: { id: true, email: true, externalAuthId: true, name: true },
  });

type UserRow = NonNullable<Awaited<ReturnType<typeof readUserRow>>>;

const writtenUserSelect = {
  id: true,
  email: true,
  name: true,
  createdAt: true,
} as const;

const isUniqueClash = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";

/**
 * Point the row at the session's identity when `decide` allows it. The row
 * is locked while it is read again, decided on and written, so two sign-ins
 * of one person take turns: one that read the row before another re-pointed
 * it decides on what that one wrote, never on its own stale read. The lock
 * holds the row only while it still has the session's email: a row renamed
 * (or deleted) since it was read is not this session's to take.
 * "conflict": refused, and the row is unchanged (the decision's record of
 * the refusal is kept).
 */
const relinkUserIdentity = async (
  userId: string,
  session: SessionUser,
  decide: IdentityDecider,
  data: SessionAttributes,
) => {
  const decideOnRow = await decide(session);
  return db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} AND email = ${session.email} FOR UPDATE`;
    const current = await tx.user.findFirst({
      where: { id: userId, email: session.email },
      select: { id: true, email: true, externalAuthId: true },
    });
    if (!current) return "conflict" as const;
    if (
      current.externalAuthId !== session.id &&
      (await decideOnRow(current, tx)) === "reject"
    ) {
      return "conflict" as const;
    }
    return tx.user.update({
      where: { id: userId },
      data: { externalAuthId: session.id, ...data },
      select: writtenUserSelect,
    });
  });
};

/**
 * Write the sign-in to the row its email already has, or make the row. A
 * row that already names this identity is updated without the identity
 * column: a request that read it before another sign-in re-pointed the row
 * must not point it back.
 */
const writeUserRow = async (
  session: SessionUser,
  decide: IdentityDecider,
  extra: SessionAttributes,
  existing: UserRow | null,
) => {
  const signIn = { lastLoginAt: new Date(), ...extra };
  if (!existing) {
    return db.user.create({
      data: {
        externalAuthId: session.id,
        email: session.email,
        name: session.name,
        ...signIn,
      },
      select: writtenUserSelect,
    });
  }
  // The provider's name only fills a row that has none (one a directory
  // made without a name). A name the person saved (`PATCH /v2/me`)
  // survives every later sign-in.
  const data = { ...(existing.name ? {} : { name: session.name }), ...signIn };
  if (existing.externalAuthId === session.id) {
    return db.user.update({
      where: { id: existing.id },
      data,
      select: writtenUserSelect,
    });
  }
  return relinkUserIdentity(existing.id, session, decide, data);
};

/**
 * The session's user row, read, decided on and written.
 *
 * A person's first sign-in from two tabs at once runs this twice side by
 * side: both read no row and both insert. The insert that loses can meet the
 * other's row on a unique column (P2002) instead of updating it. That request
 * reads again and writes once more, now onto the row the other tab made,
 * deciding on that row like any other. Nothing else is retried: a clash on a
 * row this request already saw, or with no row under this email (the same
 * identity under another email), is a real error.
 */
export const syncSessionUserRow = async (
  session: SessionUser,
  decide: IdentityDecider,
  extra: SessionAttributes = {},
): Promise<SessionUserSync> => {
  const existing = await readUserRow(session.email);
  try {
    const user = await writeUserRow(session, decide, extra, existing);
    if (user === "conflict") return user;
    return { user, firstSignIn: !existing, madeRow: !existing };
  } catch (err) {
    if (existing || !isUniqueClash(err)) throw err;
    const madeByOther = await readUserRow(session.email);
    if (!madeByOther) throw err;
    const user = await writeUserRow(session, decide, extra, madeByOther);
    if (user === "conflict") return user;
    return { user, firstSignIn: true, madeRow: false };
  }
};
