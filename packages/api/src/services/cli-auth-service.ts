import { randomBytes } from "crypto";
import { db, type Prisma } from "@onecli/db";
import { inTx } from "./audit-service";
import { getCrypto } from "../providers/crypto";
import { ciphertextOwner } from "../lib/ciphertext-owners";
import { ServiceError } from "./errors";
import {
  createManagingKey,
  defaultWorkspaceIn,
  keyExpiry,
} from "./managing-key-service";
import type { ManagingKeyView } from "./managing-key-service";

const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CLEANUP_AGE_MS = 60 * 60 * 1000; // 1 hour

/** The name of a key `onecli login` makes. A clash gets a number. */
export const CLI_LOGIN_KEY_NAME = "onecli login on a terminal";
const MAX_NAME_TRIES = 20;

/**
 * Create a pending CLI auth session.
 * The caller receives a code and auth URL to show the user.
 */
export const createCliAuthSession = async (
  appUrl: string,
  /** Which agent runs `onecli login`, as the CLI said. Null: unknown. */
  agentKind: string | null = null,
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
    data: { code, expiresAt, agentKind },
  });

  return {
    code,
    auth_url: `${appUrl}/auth/cli?code=${code}`,
  };
};

export type PollResult =
  | { status: "pending" }
  | { status: "expired" }
  | {
      status: "ok";
      api_key: string;
      workspace_id: string | null;
      /** ISO 8601. null only for a login key made before expiries. */
      expires_at: string | null;
    };

/**
 * Poll a CLI auth session by code. On the first poll after confirm it hands
 * out the new key once: the stored copy is decrypted, then cleared in the
 * same conditional write, so a second poll finds nothing.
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
    },
  });

  if (!session) {
    throw new ServiceError("NOT_FOUND", "Session not found");
  }

  if (session.status === "pending" && session.expiresAt < new Date()) {
    await db.cliAuthSession.update({
      where: { code },
      data: { status: "expired" },
    });
    return { status: "expired" };
  }

  if (session.status === "confirmed" && session.keyCiphertext) {
    // The key's organization is the owner the copy was sealed for.
    const key = session.managingKeyId
      ? await db.managingKey.findUnique({
          where: { id: session.managingKeyId },
          select: { organizationId: true, userId: true, expiresAt: true },
        })
      : null;
    if (!key) {
      // The key was deleted after the confirm. Its sealed copy must not
      // outlive it: clear it with the status, if the row is still confirmed.
      await db.cliAuthSession.updateMany({
        where: { code, status: "confirmed" },
        data: { keyCiphertext: null, status: "expired" },
      });
      return { status: "expired" };
    }
    const token = await getCrypto().decrypt(
      session.keyCiphertext,
      ciphertextOwner("cliAuthSession", key.organizationId, session.id),
    );
    const { count } = await db.cliAuthSession.updateMany({
      where: { code, status: "confirmed", keyCiphertext: { not: null } },
      data: { keyCiphertext: null, status: "consumed" },
    });
    // Another poll took it first.
    if (count === 0) return { status: "expired" };

    const workspace = await defaultWorkspaceIn(key.userId, key.organizationId);
    return {
      status: "ok",
      api_key: token,
      workspace_id: workspace?.id ?? null,
      expires_at: key.expiresAt?.toISOString() ?? null,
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
 * and the key it made still stands: a second Confirm (a double click, a
 * reload) is then the same success. Another person's confirm, or one for
 * another organization, is not.
 */
export const isCliAuthSessionConfirmedBy = async (
  input: ConfirmCliAuthInput,
): Promise<boolean> => {
  const session = await db.cliAuthSession.findUnique({
    where: { code: input.code },
    select: { status: true, managingKeyId: true },
  });
  if (
    !session?.managingKeyId ||
    (session.status !== "confirmed" && session.status !== "consumed")
  )
    return false;
  const key = await db.managingKey.findFirst({
    where: {
      id: session.managingKeyId,
      organizationId: input.organizationId,
      userId: input.userId,
      revokedAt: null,
    },
    select: { id: true },
  });
  return key !== null;
};

/**
 * The vault a brand-new account starts in once it approved this sign-in:
 * the person's own personal vault in this organization, when the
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
      personalUserId: input.userId,
      organization: { createdAt: { gte: session.createdAt } },
    },
    select: { id: true },
  });
  return vault?.id ?? null;
};

/**
 * Confirm a CLI auth session: make a new managing key for the person in
 * this organization (`manage` only, 90 days), and keep it encrypted on
 * the session until the first poll. The key and the session change in one
 * transaction, so a confirm that loses a race leaves no key behind. Pass
 * `tx` to run in the caller's transaction (its audit row rides in it).
 */
export const confirmCliAuthSession = async (
  input: ConfirmCliAuthInput,
  tx?: Prisma.TransactionClient,
): Promise<ManagingKeyView> => {
  const client = tx ?? db;
  const session = await client.cliAuthSession.findUnique({
    where: { code: input.code },
    select: { id: true, status: true, expiresAt: true, agentKind: true },
  });

  if (!session) {
    throw new ServiceError("NOT_FOUND", "Session not found");
  }

  if (session.expiresAt < new Date()) {
    // Outside any caller transaction: the expiry must stick even though
    // the confirm then fails.
    await db.cliAuthSession.update({
      where: { code: input.code },
      data: { status: "expired" },
    });
    throw new ServiceError("BAD_REQUEST", "Session expired");
  }

  if (session.status !== "pending") {
    throw new ServiceError("CONFLICT", "Session already confirmed");
  }

  return inTx(tx, async (tx) => {
    let made: Awaited<ReturnType<typeof createManagingKey>> | null = null;
    for (let n = 1; n <= MAX_NAME_TRIES && !made; n++) {
      const name =
        n === 1 ? CLI_LOGIN_KEY_NAME : `${CLI_LOGIN_KEY_NAME} (${n})`;
      const taken = await tx.managingKey.count({
        where: {
          organizationId: input.organizationId,
          userId: input.userId,
          name,
          revokedAt: null,
        },
      });
      if (taken > 0) continue;
      made = await createManagingKey(
        {
          organizationId: input.organizationId,
          userId: input.userId,
          name,
          permissions: ["manage"],
          expiresAt: keyExpiry(90),
          createdVia: "cli_login",
          agentKind: session.agentKind,
        },
        tx,
      );
    }
    if (!made) {
      throw new ServiceError(
        "CONFLICT",
        "Too many onecli login keys. Revoke some, then try again.",
      );
    }

    // Sealed for this session row in the key's organization.
    const keyCiphertext = await getCrypto().encrypt(
      made.token,
      ciphertextOwner("cliAuthSession", input.organizationId, session.id),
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
        managingKeyId: made.key.id,
      },
    });
    if (count === 0) {
      throw new ServiceError("CONFLICT", "Session already confirmed");
    }
    return made.key;
  });
};
