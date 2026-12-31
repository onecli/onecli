import { randomBytes } from "crypto";
import { z } from "zod";
import { db, type Prisma } from "@onecli/db";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { logger } from "../lib/logger";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  inTx,
  writeSystemAuditRowOrThrow,
} from "./audit-service";
import { getCrypto } from "../providers/crypto";
import { ciphertextOwner } from "../lib/ciphertext-owners";
import { ServiceError } from "./errors";
import { signInDeviceInTx } from "./device-service";
import type { SignedInDevice } from "./device-service";
import { defaultWorkspaceIn } from "./managing-key-service";

/**
 * `onecli login`: a terminal asks for a code, its person confirms it in the
 * browser, and the terminal polls once for the device key the confirm made
 * (`device-service.ts`). The key is kept sealed on the sign-in's row from
 * the confirm to that one poll, never in the clear.
 */

const SESSION_TTL_MS = 5 * 60 * 1000; // 5 minutes
/** How long after a code's end a confirmed sign-in still hands its key
 *  out: a confirm in the code's last second leaves the terminal this long
 *  to poll. After it the sealed copy is cleared and never handed out. */
const HAND_OUT_GRACE_MS = SESSION_TTL_MS;
/** How long a sign-in's row is kept after its code's end. */
const CLEANUP_AGE_MS = 60 * 60 * 1000; // 1 hour
/** How often the clean-up runs. */
const CLEANUP_EVERY_MS = 10 * 60 * 1000;
/** Rows one read of the clean-up takes at most. A test passes fewer. */
const BATCH = 500;

/** The audit row's `systemActor` when a key nobody picked up is revoked. */
export const CLI_SIGN_IN_CLEANUP_ACTOR = "cli-login-cleanup";

/** The device key, as it is sealed on the sign-in's row until the poll. */
const sealedKeySchema = z.object({ deviceKey: z.string() });

/** What the terminal said when it asked for a code. Hints and labels only. */
export interface CliAuthAsk {
  /** Which agent runs `onecli login`, as the CLI said. Null: unknown. */
  agentKind: string | null;
  /** `onecli login --use-only`: the device key only starts sessions. */
  useOnly: boolean;
  /** What the terminal calls its device. Null: it gave no usable name. */
  deviceName: string | null;
  /** The device the terminal says it already is. A hint: the confirm
   *  decides whether it is. */
  deviceId: string | null;
}

/**
 * Create a pending CLI auth session.
 * The caller receives a code and auth URL to show the user.
 */
export const createCliAuthSession = async (appUrl: string, ask: CliAuthAsk) => {
  const code = randomBytes(16).toString("hex");
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS);

  // A `select`, so the create reads back one column, not every column, and
  // a column dropped later cannot fail it.
  await db.cliAuthSession.create({
    data: { code, expiresAt, ...ask },
    select: { code: true },
  });

  return {
    code,
    auth_url: `${appUrl}/auth/cli?code=${code}`,
  };
};

/** What the terminal behind a sign-in code asked for, as the approval page
 *  shows it before the person confirms. */
export interface CliAuthAskView {
  /** A device key that only starts agent sessions (`onecli login
   *  --use-only`). */
  useOnly: boolean;
  /** The name the terminal gave itself: a label, never trusted. null when
   *  it gave none. */
  deviceName: string | null;
}

/** What the terminal behind `code` asked for. Nothing asked for a code that
 *  is not there. */
export const cliAuthAskOf = async (code: string): Promise<CliAuthAskView> => {
  const session = await db.cliAuthSession.findUnique({
    where: { code },
    select: { useOnly: true, deviceName: true },
  });
  return {
    useOnly: session?.useOnly === true,
    deviceName: session?.deviceName ?? null,
  };
};

export type PollResult =
  | { status: "pending" }
  | { status: "expired" }
  | {
      status: "ok";
      device_key: string;
      /** ISO 8601. */
      device_key_expires_at: string;
      /** The device the key belongs to. */
      device: { id: string; name: string };
      /** Whether the key may manage, or only starts agent sessions. */
      manages: boolean;
      workspace_id: string | null;
    };

/**
 * What a confirm made, read for the poll that hands it out. Null when
 * there is nothing whole to hand out: the key was revoked since (signed
 * out, or replaced by a later sign-in), or its device was signed out.
 */
const confirmedDeviceOf = async (session: { deviceKeyId: string | null }) => {
  if (!session.deviceKeyId) return null;
  const key = await db.identityAuthKey.findFirst({
    where: {
      id: session.deviceKeyId,
      revokedAt: null,
      identity: { deletedAt: null, vaultId: null, userId: { not: null } },
    },
    select: {
      organizationId: true,
      expiresAt: true,
      permissions: true,
      identity: { select: { id: true, name: true, userId: true } },
    },
  });
  const userId = key?.identity.userId;
  // A confirm makes a device key, and a device key always has its end.
  if (!key || !userId || !key.expiresAt) return null;
  return {
    organizationId: key.organizationId,
    userId,
    device: { id: key.identity.id, name: key.identity.name },
    expiresAt: key.expiresAt,
    manages: key.permissions.includes("manage"),
  };
};

/**
 * Poll a CLI auth session by code. On the first poll after confirm it hands
 * out the device key once: the stored copy is decrypted, then cleared in
 * the same conditional write, so a second poll finds nothing. A poll that
 * comes too long after the code's end is handed nothing, and gives the
 * sign-in up (`abandonCliSignIn`): the copy is cleared and its key revoked.
 */
export const pollCliAuthSession = async (code: string): Promise<PollResult> => {
  const session = await db.cliAuthSession.findUnique({
    where: { code },
    select: {
      id: true,
      status: true,
      expiresAt: true,
      keyCiphertext: true,
      deviceKeyId: true,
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
    if (session.expiresAt.getTime() + HAND_OUT_GRACE_MS < now) {
      // Nobody picked the key up in time: nobody may, ever. A give-up that
      // fails is left to the clean-up, which tries again: this terminal
      // gets nothing either way.
      await abandonCliSignIn(session.id, new Date(now)).catch((err: unknown) =>
        logger.warn(
          { err, cliAuthSessionId: session.id },
          "cli sign-in: a late poll could not give the sign-in up",
        ),
      );
      return { status: "expired" };
    }
    const made = await confirmedDeviceOf(session);
    if (!made) {
      // The sealed copy must not outlive what it holds, or its own time:
      // clear it with the status, if the row is still confirmed.
      await db.cliAuthSession.updateMany({
        where: { code, status: "confirmed" },
        data: { keyCiphertext: null, status: "expired" },
      });
      return { status: "expired" };
    }
    // The device's organization is the owner the copy was sealed for.
    const sealed = sealedKeySchema.parse(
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
      device_key: sealed.deviceKey,
      device_key_expires_at: made.expiresAt.toISOString(),
      device: made.device,
      manages: made.manages,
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
 * and the device key it made still stands: a second Confirm (a double
 * click, a reload) is then the same success. Another person's confirm, or
 * one for another organization, is not.
 */
export const isCliAuthSessionConfirmedBy = async (
  input: ConfirmCliAuthInput,
): Promise<boolean> => {
  const session = await db.cliAuthSession.findUnique({
    where: { code: input.code },
    select: { status: true, deviceKeyId: true },
  });
  if (
    !session?.deviceKeyId ||
    (session.status !== "confirmed" && session.status !== "consumed")
  )
    return false;
  const key = await db.identityAuthKey.findFirst({
    where: {
      id: session.deviceKeyId,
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
export type ConfirmedCliAuth = Omit<SignedInDevice, "token" | "tokenId">;

/**
 * Confirm a CLI auth session for the person in this organization: sign
 * their device in (`signInDeviceInTx`: keep or make the device, replace its
 * key with one new device key) and keep that key sealed on the session
 * until the first poll. Everything changes in one transaction, so a
 * confirm that loses a race leaves no device and no key behind. Pass `tx`
 * to run in the caller's transaction (its audit rows ride in it).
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
      deviceName: true,
      deviceId: true,
    },
  });

  if (!session) {
    throw new ServiceError("NOT_FOUND", "Session not found");
  }

  if (session.expiresAt < new Date()) {
    // Outside any caller transaction: the expiry must stick even though
    // the confirm then fails. Only a pending row expires here: one that
    // was confirmed keeps its status, and its key its one hand-out.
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
    const { token, device, key, manages, replacedKeyCount } =
      await signInDeviceInTx(
        tx,
        {
          organizationId,
          userId,
          deviceId: session.deviceId,
          deviceName: session.deviceName,
          agentKind: session.agentKind,
          useOnly: session.useOnly,
        },
        new Date(),
      );
    // Sealed for this session row in the device's organization.
    const keyCiphertext = await getCrypto().encrypt(
      JSON.stringify({
        deviceKey: token,
      } satisfies z.infer<typeof sealedKeySchema>),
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
        deviceKeyId: key.id,
      },
    });
    if (count === 0) {
      throw new ServiceError("CONFLICT", "Session already confirmed");
    }
    return { device, key, manages, replacedKeyCount };
  });
};

/**
 * Gives up a confirmed sign-in whose key nobody picked up: clears its sealed
 * copy and revokes the device key the confirm made, with an audit row, in
 * one transaction. The copy is cleared by the same conditional write as the
 * poll's hand-out, so exactly one of them wins it: a poll that got the key
 * keeps it, and a key revoked here was never handed out. A key a later
 * sign-in already replaced is not revoked twice. The device stays. Answers
 * whether this call cleared the copy.
 */
const abandonCliSignIn = async (id: string, now: Date): Promise<boolean> => {
  const revoked = await db.$transaction(async (tx) => {
    const [cleared] = await tx.cliAuthSession.updateManyAndReturn({
      where: { id, status: "confirmed", keyCiphertext: { not: null } },
      data: { keyCiphertext: null, status: "expired" },
      select: { deviceKeyId: true },
    });
    if (!cleared) return { cleared: false, organizationId: null };
    if (!cleared.deviceKeyId) return { cleared: true, organizationId: null };
    const [key] = await tx.identityAuthKey.updateManyAndReturn({
      where: { id: cleared.deviceKeyId, revokedAt: null },
      data: { revokedAt: now },
      select: { id: true, organizationId: true, identityId: true },
    });
    if (!key) return { cleared: true, organizationId: null };
    await writeSystemAuditRowOrThrow(
      tx,
      {
        organizationId: key.organizationId,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.DEVICE_KEY,
        status: AUDIT_STATUS.SUCCESS,
        source: AUDIT_SOURCE.API,
        // Ids only: never the key.
        metadata: {
          deviceKeyId: key.id,
          deviceId: key.identityId,
          reason: "not_picked_up",
        },
      },
      CLI_SIGN_IN_CLEANUP_ACTOR,
    );
    return { cleared: true, organizationId: key.organizationId };
  });
  // A device has no vault: its organization's flush covers it.
  if (revoked.organizationId) {
    await flushGatewayCache({ organizationId: revoked.organizationId });
  }
  return revoked.cleared;
};

/** What one run of the sign-in clean-up did. */
export interface CliSignInCleanupRun {
  /** Sign-ins whose key nobody picked up, given up and their key revoked. */
  abandoned: number;
  /** Rows deleted, an hour after their code's end. */
  deleted: number;
}

/**
 * One run of the sign-in clean-up: gives up every confirmed sign-in whose
 * key was not picked up within its wait (`abandonCliSignIn`), a batch at a
 * time by id, then deletes the rows whose code ended over an hour ago. A
 * row that still holds a sealed copy (its give-up failed) is kept for the
 * next run.
 */
export const runCliSignInCleanup = async (
  now: Date = new Date(),
  batch: number = BATCH,
): Promise<CliSignInCleanupRun> => {
  let abandoned = 0;
  let after: string | undefined;
  for (;;) {
    // No index serves this scan. Rows are deleted an hour after their
    // code's end, so the table stays small: index it if that changes.
    const page = await db.cliAuthSession.findMany({
      where: {
        status: "confirmed",
        keyCiphertext: { not: null },
        expiresAt: { lt: new Date(now.getTime() - HAND_OUT_GRACE_MS) },
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: "asc" },
      select: { id: true },
      take: batch,
    });
    for (const { id } of page) {
      try {
        if (await abandonCliSignIn(id, now)) abandoned += 1;
      } catch (err) {
        logger.warn(
          { err, cliAuthSessionId: id },
          "cli sign-in clean-up: a sign-in nobody picked up was not given up",
        );
      }
    }
    if (page.length < batch) break;
    after = page[page.length - 1]?.id;
  }
  const { count: deleted } = await db.cliAuthSession.deleteMany({
    where: {
      expiresAt: { lt: new Date(now.getTime() - CLEANUP_AGE_MS) },
      keyCiphertext: null,
    },
  });
  return { abandoned, deleted };
};

/**
 * The sign-in clean-up, started once by the api-server: shortly after
 * boot, then every ten minutes, so a key nobody picked up is revoked
 * within minutes of its wait. Timers are unref'd so they never hold the
 * process. The log line holds counts only.
 */
export const startCliSignInCleanup = (): (() => void) => {
  const run = () =>
    runCliSignInCleanup()
      .then((counts) => {
        if (counts.abandoned > 0 || counts.deleted > 0) {
          logger.info(counts, "cli sign-in clean-up: old sign-ins cleared");
        }
      })
      .catch((err: unknown) =>
        logger.error({ err }, "cli sign-in clean-up failed"),
      );
  const first = setTimeout(run, 60_000);
  first.unref();
  const interval = setInterval(run, CLEANUP_EVERY_MS);
  interval.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
};
