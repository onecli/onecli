import { randomBytes } from "crypto";
import { z } from "zod";
import { db, type Prisma } from "@onecli/db";
import { inTx } from "./audit-service";
import { getCrypto } from "../providers/crypto";
import { ciphertextOwner } from "../lib/ciphertext-owners";
import { ServiceError } from "./errors";
import {
  createAuthKeyInTx,
  revokeAuthKeysOfIdentitiesInTx,
} from "./auth-key-service";
import { lockComputersOf } from "./computers-lock";
import { MAX_IDENTITY_NAME_LENGTH } from "./identity-service";
import { isNameTaken, keyEndsAt } from "../lib/key-rules";
import { createManagingKey, defaultWorkspaceIn } from "./managing-key-service";

const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
/** How long after a code's end a confirmed sign-in still hands its keys
 *  out: a confirm in the code's last second leaves the terminal this long
 *  to poll. After it the sealed copy is cleared and never handed out. */
const HAND_OUT_GRACE_MS = SESSION_TTL_MS;
const CLEANUP_AGE_MS = 60 * 60 * 1000; // 1 hour

/** The name of a key `onecli login` makes: the API key, where a clash gets
 *  a number, and the computer's auth key, which replaces the one before. */
export const CLI_LOGIN_KEY_NAME = "onecli login on a terminal";
/** A new computer whose terminal gave no name it can be shown by. */
const DEFAULT_COMPUTER_NAME = "Computer";
const MAX_NAME_TRIES = 20;
/** How long both keys of a sign-in last. */
const CLI_LOGIN_KEY_DAYS = 90;

/**
 * The first of `base`, `base (2)`, `base (3)`, ... that is not taken. Null
 * when every try is taken. With `maxLength`, the base is cut so the name
 * fits with its number.
 */
const firstFreeName = async (
  base: string,
  isTaken: (name: string) => Promise<boolean>,
  maxLength = Infinity,
): Promise<string | null> => {
  for (let n = 1; n <= MAX_NAME_TRIES; n++) {
    const number = n === 1 ? "" : ` (${n})`;
    const name = `${base.slice(0, maxLength - number.length).trimEnd()}${number}`;
    if (!(await isTaken(name))) return name;
  }
  return null;
};

/**
 * The two tokens of a sign-in, as they are sealed together on its row
 * until the first poll. `apiKey` is null for `onecli login --use-only`.
 */
const sealedKeysSchema = z.object({
  apiKey: z.string().nullable(),
  authKey: z.string(),
});

/**
 * Create a pending CLI auth session.
 * The caller receives a code and auth URL to show the user.
 */
export const createCliAuthSession = async (
  appUrl: string,
  options: {
    /** Which agent runs `onecli login`, as the CLI said. Null: unknown. */
    agentKind: string | null;
    /** `onecli login --use-only`: the computer gets no API key. */
    useOnly: boolean;
    /** What the terminal calls its computer. Null: it gave no usable name. */
    computerName: string | null;
    /** The computer the terminal says it already is. A hint: the confirm
     *  decides whether it is. */
    identityId: string | null;
  },
) => {
  // Lazy cleanup of old sessions (fire-and-forget, don't block the response)
  void db.cliAuthSession
    .deleteMany({
      where: { expiresAt: { lt: new Date(Date.now() - CLEANUP_AGE_MS) } },
    })
    .catch(() => {});

  const code = randomBytes(16).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  await db.cliAuthSession.create({
    data: {
      code,
      expiresAt,
      agentKind: options.agentKind,
      useOnly: options.useOnly,
      computerName: options.computerName,
      identityId: options.identityId,
    },
  });

  return {
    code,
    auth_url: `${appUrl}/auth/cli?code=${code}`,
  };
};

/**
 * Whether the terminal behind `code` asked for no API key
 * (`onecli login --use-only`), so the approval page can say what it makes
 * before the person confirms. False for a code that is not there.
 */
export const cliAuthAsksUseOnly = async (code: string): Promise<boolean> => {
  const session = await db.cliAuthSession.findUnique({
    where: { code },
    select: { useOnly: true },
  });
  return session?.useOnly === true;
};

export type PollResult =
  | { status: "pending" }
  | { status: "expired" }
  | {
      status: "ok";
      /** null for `onecli login --use-only`. */
      api_key: string | null;
      /** ISO 8601. null when there is no API key. */
      api_key_expires_at: string | null;
      auth_key: string;
      /** ISO 8601. */
      auth_key_expires_at: string;
      /** The computer the auth key belongs to. */
      identity: { id: string; name: string };
      workspace_id: string | null;
    };

/**
 * What a confirm made, read for the poll that hands it out. Null when
 * there is nothing whole to hand out: a key the confirm made was revoked
 * or deleted since, or its computer was. A row with no auth key (one a
 * server of the release before confirmed) reads the same.
 */
const confirmedKeysOf = async (session: {
  identityAuthKeyId: string | null;
  managingKeyId: string | null;
}) => {
  if (!session.identityAuthKeyId) return null;
  const [authKey, apiKey] = await Promise.all([
    db.identityAuthKey.findFirst({
      where: {
        id: session.identityAuthKeyId,
        revokedAt: null,
        identity: { deletedAt: null, userId: { not: null } },
      },
      select: {
        organizationId: true,
        expiresAt: true,
        identity: { select: { id: true, name: true, userId: true } },
      },
    }),
    session.managingKeyId
      ? db.managingKey.findFirst({
          where: { id: session.managingKeyId, revokedAt: null },
          select: { expiresAt: true },
        })
      : null,
  ]);
  const userId = authKey?.identity.userId;
  if (!authKey || !userId) return null;
  if (session.managingKeyId && !apiKey) return null;
  return {
    organizationId: authKey.organizationId,
    userId,
    identity: { id: authKey.identity.id, name: authKey.identity.name },
    authKeyExpiresAt: authKey.expiresAt,
    apiKeyExpiresAt: apiKey?.expiresAt ?? null,
  };
};

/**
 * Poll a CLI auth session by code. On the first poll after confirm it hands
 * out the new keys once: the stored copy is decrypted, then cleared in the
 * same conditional write, so a second poll finds nothing. A poll that comes
 * too long after the code's end is handed nothing, and clears the copy.
 */
export const pollCliAuthSession = async (code: string): Promise<PollResult> => {
  const session = await db.cliAuthSession.findUnique({
    where: { code },
    select: {
      id: true,
      status: true,
      expiresAt: true,
      keyCiphertext: true,
      managingKeyId: true,
      identityAuthKeyId: true,
    },
  });

  if (!session) {
    throw new ServiceError("NOT_FOUND", "Session not found");
  }

  const now = Date.now();
  if (session.status === "pending" && session.expiresAt.getTime() < now) {
    // Only while it is still pending: a confirm may have crossed this read.
    await db.cliAuthSession.updateMany({
      where: { code, status: "pending" },
      data: { status: "expired" },
    });
    return { status: "expired" };
  }

  if (session.status === "confirmed" && session.keyCiphertext) {
    const tooLate = session.expiresAt.getTime() + HAND_OUT_GRACE_MS < now;
    const made = tooLate ? null : await confirmedKeysOf(session);
    if (!made) {
      // The sealed copy must not outlive what it holds, or its own time:
      // clear it with the status, if the row is still confirmed.
      await db.cliAuthSession.updateMany({
        where: { code, status: "confirmed" },
        data: { keyCiphertext: null, status: "expired" },
      });
      return { status: "expired" };
    }
    // The computer's organization is the owner the copy was sealed for.
    const sealed = sealedKeysSchema.parse(
      JSON.parse(
        await getCrypto().decrypt(
          session.keyCiphertext,
          ciphertextOwner("cliAuthSession", made.organizationId, session.id),
        ),
      ),
    );
    const { count } = await db.cliAuthSession.updateMany({
      where: { code, status: "confirmed", keyCiphertext: { not: null } },
      data: { keyCiphertext: null, status: "consumed" },
    });
    // Another poll took it first.
    if (count === 0) return { status: "expired" };

    const workspace = await defaultWorkspaceIn(
      made.userId,
      made.organizationId,
    );
    return {
      status: "ok",
      api_key: sealed.apiKey,
      api_key_expires_at: made.apiKeyExpiresAt?.toISOString() ?? null,
      auth_key: sealed.authKey,
      auth_key_expires_at: made.authKeyExpiresAt.toISOString(),
      identity: made.identity,
      workspace_id: workspace?.id ?? null,
    };
  }

  if (session.status === "expired" || session.status === "consumed") {
    return { status: "expired" };
  }

  return { status: "pending" };
};

export interface ConfirmCliAuthInput {
  code: string;
  organizationId: string;
  userId: string;
}

/**
 * Whether this person already confirmed this code for this organization,
 * and the auth key it made still stands: a second Confirm (a double click,
 * a reload) is then the same success. Another person's confirm, or one for
 * another organization, is not.
 */
export const isCliAuthSessionConfirmedBy = async (
  input: ConfirmCliAuthInput,
): Promise<boolean> => {
  const session = await db.cliAuthSession.findUnique({
    where: { code: input.code },
    select: { status: true, identityAuthKeyId: true },
  });
  if (
    !session?.identityAuthKeyId ||
    (session.status !== "confirmed" && session.status !== "consumed")
  )
    return false;
  const key = await db.identityAuthKey.findFirst({
    where: {
      id: session.identityAuthKeyId,
      organizationId: input.organizationId,
      revokedAt: null,
      identity: { userId: input.userId },
    },
    select: { id: true },
  });
  return key !== null;
};

/**
 * The vault a brand-new account starts in once it approved this sign-in:
 * the first vault the person made in this organization, when the
 * organization was made after the sign-in began. Only a sign-up through
 * the approval link does that, so the browser carries on to the first-run
 * steps. Null for an organization that was there before (an agent the
 * person signs in from the dashboard, a second terminal), who stay on the
 * approval page. It only picks a page: it gives nobody access to anything.
 */
export const firstRunVaultFor = async (
  input: ConfirmCliAuthInput,
): Promise<string | null> => {
  const session = await db.cliAuthSession.findUnique({
    where: { code: input.code },
    select: { createdAt: true },
  });
  if (!session) return null;
  const vault = await db.workspace.findFirst({
    where: {
      organizationId: input.organizationId,
      createdByUserId: input.userId,
      organization: { createdAt: { gte: session.createdAt } },
    },
    select: { id: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return vault?.id ?? null;
};

/** What a confirm made and changed: what its audit rows name. */
export interface ConfirmedCliAuth {
  /** The person's computer. `made`: this confirm made it. */
  computer: { id: string; name: string; made: boolean };
  authKey: { id: string; name: string };
  /** The computer's earlier auth keys, which this sign-in replaced. */
  revokedAuthKeyCount: number;
  /** null for `onecli login --use-only`. */
  apiKey: { id: string; name: string } | null;
}

/**
 * The person's computer this sign-in is for. The one the terminal named is
 * kept only when it is a live computer of this person in this
 * organization. Any other id (another person's, another organization's, a
 * vault's identity, a deleted computer, one that never was) reads as no id,
 * with nothing said about it, and a new computer is made: the id is a
 * hint, never a credential.
 *
 * A kept computer's row is locked until the transaction ends, so two
 * sign-ins on one computer replace its auth key one after the other. The
 * caller holds the person's computers lock, so the name read here is still
 * free at the insert.
 */
const keepOrMakeComputerInTx = async (
  tx: Prisma.TransactionClient,
  person: { organizationId: string; userId: string },
  asked: { identityId: string | null; computerName: string | null },
): Promise<ConfirmedCliAuth["computer"]> => {
  const { organizationId, userId } = person;
  if (asked.identityId) {
    const [kept] = await tx.$queryRaw<
      { id: string; name: string }[]
    >`SELECT id, name FROM identities WHERE id = ${asked.identityId} AND organization_id = ${organizationId} AND user_id = ${userId} AND vault_id IS NULL AND deleted_at IS NULL FOR UPDATE`;
    if (kept) return { id: kept.id, name: kept.name, made: false };
  }
  const name = await firstFreeName(
    asked.computerName ?? DEFAULT_COMPUTER_NAME,
    async (name) =>
      (await tx.identity.count({
        where: { organizationId, userId, name, deletedAt: null },
      })) > 0,
    MAX_IDENTITY_NAME_LENGTH,
  );
  if (!name) {
    throw new ServiceError(
      "CONFLICT",
      "Too many computers with this name. Remove some, then try again.",
    );
  }
  try {
    const made = await tx.identity.create({
      data: { organizationId, userId, name, createdByUserId: userId },
      select: { id: true, name: true },
    });
    return { ...made, made: true };
  } catch (err) {
    // A guard only: under the person's computers lock no other sign-in can
    // take the name between the read and the insert.
    if (isNameTaken(err)) {
      throw new ServiceError("CONFLICT", "Try the sign-in again.");
    }
    throw err;
  }
};

/**
 * Confirm a CLI auth session for the person in this organization: keep or
 * make their computer, revoke that computer's earlier auth keys, make one
 * auth key for it, and make an API key (`manage`) unless the CLI asked
 * with `--use-only`. Both keys last 90 days and are kept encrypted
 * together on the session until the first poll. Everything changes in one
 * transaction, so a confirm that loses a race leaves no computer and no
 * key behind. Two confirms of one person run one after the other (the
 * person's computers lock), so each finds the names the other took. Pass
 * `tx` to run in the caller's transaction (its audit rows ride in it).
 */
export const confirmCliAuthSession = async (
  input: ConfirmCliAuthInput,
  tx?: Prisma.TransactionClient,
): Promise<ConfirmedCliAuth> => {
  const client = tx ?? db;
  const session = await client.cliAuthSession.findUnique({
    where: { code: input.code },
    select: {
      id: true,
      status: true,
      expiresAt: true,
      agentKind: true,
      useOnly: true,
      computerName: true,
      identityId: true,
    },
  });

  if (!session) {
    throw new ServiceError("NOT_FOUND", "Session not found");
  }

  if (session.expiresAt < new Date()) {
    // Outside any caller transaction: the expiry must stick even though
    // the confirm then fails. Only a pending row expires here: one that
    // was confirmed keeps its status, and its keys their one hand-out.
    await db.cliAuthSession.updateMany({
      where: { code: input.code, status: "pending" },
      data: { status: "expired" },
    });
    throw new ServiceError("BAD_REQUEST", "Session expired");
  }

  if (session.status !== "pending") {
    throw new ServiceError("CONFLICT", "Session already confirmed");
  }

  const { organizationId, userId } = input;
  return inTx(tx, async (tx) => {
    // First: the names read below (the computer's, the API key's) are then
    // read by one sign-in of this person at a time.
    await lockComputersOf(tx, { organizationId, userId });
    const now = new Date();
    const expiresAt = keyEndsAt(CLI_LOGIN_KEY_DAYS, now);
    const computer = await keepOrMakeComputerInTx(
      tx,
      { organizationId, userId },
      session,
    );
    const revokedAuthKeyCount = computer.made
      ? 0
      : await revokeAuthKeysOfIdentitiesInTx(
          tx,
          organizationId,
          [computer.id],
          now,
        );
    const authKey = await createAuthKeyInTx(tx, {
      identity: { id: computer.id, organizationId },
      name: CLI_LOGIN_KEY_NAME,
      expiresAt,
      createdByUserId: userId,
      createdByKeyId: null,
    });

    let apiKey: Awaited<ReturnType<typeof createManagingKey>> | null = null;
    if (!session.useOnly) {
      const name = await firstFreeName(
        CLI_LOGIN_KEY_NAME,
        async (name) =>
          (await tx.managingKey.count({
            where: { organizationId, userId, name, revokedAt: null },
          })) > 0,
      );
      if (!name) {
        throw new ServiceError(
          "CONFLICT",
          "Too many onecli login keys. Revoke some, then try again.",
        );
      }
      apiKey = await createManagingKey(
        {
          organizationId,
          userId,
          name,
          permissions: ["manage"],
          expiresAt,
          createdVia: "cli_login",
          agentKind: session.agentKind,
        },
        tx,
      );
    }

    // Sealed for this session row in the computer's organization.
    const keyCiphertext = await getCrypto().encrypt(
      JSON.stringify({
        apiKey: apiKey?.token ?? null,
        authKey: authKey.token,
      } satisfies z.infer<typeof sealedKeysSchema>),
      ciphertextOwner("cliAuthSession", organizationId, session.id),
    );
    const { count } = await tx.cliAuthSession.updateMany({
      where: {
        code: input.code,
        status: "pending",
        expiresAt: { gte: new Date() },
      },
      data: {
        status: "confirmed",
        keyCiphertext,
        managingKeyId: apiKey?.key.id ?? null,
        identityAuthKeyId: authKey.key.id,
      },
    });
    if (count === 0) {
      throw new ServiceError("CONFLICT", "Session already confirmed");
    }
    return {
      computer,
      authKey: { id: authKey.key.id, name: authKey.key.name },
      revokedAuthKeyCount,
      apiKey: apiKey ? { id: apiKey.key.id, name: apiKey.key.name } : null,
    };
  });
};
