import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { liveAuthKeyWhere } from "../lib/auth-key-life";
import { makeCredential } from "../lib/credentials";
import { firstUntakenName } from "../lib/free-name";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { isNameTaken, keyEndsAt } from "../lib/key-rules";
import type { KeyPermission } from "../providers/types";
import { liveSessionWhere } from "./agent-session-live";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  writeAuditRowOrThrow,
} from "./audit-service";
import { revokeAuthKeysOfIdentitiesInTx } from "./auth-key-service";
import { lockDevicesOf } from "./devices-lock";
import { ServiceError, nameTakenError } from "./errors";
import {
  MAX_IDENTITY_NAME_LENGTH,
  deleteIdentitiesInTx,
} from "./identity-service";
import type { DeletedIdentities } from "./identity-service";
import { activeMembershipWhere } from "./organization-service";
import type { PageSlice } from "./vault-service";

/**
 * A person's devices: what `onecli login` signs in. A device is an identity
 * with a person and no vault (`identities.user_id`). It holds at most one
 * live device key (`oc_device_...`, in `identity_auth_keys`), which acts as
 * its person with the rights it was signed in with, and never `approve`.
 *
 * Only its person reads, renames and signs a device out, here: there is no
 * view of another person's devices. Every query names the person and the
 * organizations the call reaches in its own `where`: one organization for a
 * key or a session that names one, or every organization the person is an
 * active member of for a session that names none. Another person's device,
 * and one outside that reach, are `NOT_FOUND`.
 *
 * Signing a device out deletes it (`deleteIdentitiesInTx`): its key is
 * revoked and the agent sessions it started end. A device whose key ran
 * out or was replaced stays, signed out, so the next sign-in on the same
 * terminal keeps it.
 */

/** How long a device key lasts. */
export const DEVICE_KEY_DAYS = 90;
/** The name every device key carries. Shown in the device's history. */
export const DEVICE_KEY_NAME = "onecli login";
/** A new device whose terminal gave no name it can be shown by. */
const DEFAULT_DEVICE_NAME = "Device";
/** How many numbered names a sign-in tries before it gives up. */

/** Where a device stands, as its person sees it. */
export type DeviceStatus = "signed_in" | "signed_out" | "paused";

export interface DeviceView {
  id: string;
  name: string;
  organization: { id: string; name: string };
  status: DeviceStatus;
  /** Of the live key. null when signed out. */
  agentKind: string | null;
  /** Whether the live key may `manage`. null when signed out. */
  manages: boolean | null;
  /** When the live key was made. null when signed out. */
  signedInAt: Date | null;
  /** When the live key ends. null when signed out. */
  expiresAt: Date | null;
  lastUsedAt: Date | null;
  liveSessionCount: number;
  /** Whether this call is made with this device's key. */
  current: boolean;
  createdAt: Date;
}

/** The person whose devices a call reads or changes, and its reach. */
export interface DeviceOwner {
  userId: string;
  /** The organizations the call reaches. Never empty for a real call. */
  organizationIds: readonly string[];
  /** The device whose key made this call, when one did. */
  currentDeviceId: string | null;
}

/**
 * The organizations a person's call reaches for their devices: the one it
 * names, else every organization they are an active member of.
 */
export const deviceReachOf = async (
  userId: string,
  organizationId: string | null,
): Promise<string[]> => {
  if (organizationId) return [organizationId];
  const memberships = await db.organizationMember.findMany({
    where: { userId, ...activeMembershipWhere },
    select: { organizationId: true },
  });
  return memberships.map((row) => row.organizationId);
};

/** A live device of this person, in the organizations the call reaches. */
const ownDevicesWhere = (owner: DeviceOwner) =>
  ({
    userId: owner.userId,
    organizationId: { in: [...owner.organizationIds] },
    vaultId: null,
    deletedAt: null,
  }) satisfies Prisma.IdentityWhereInput;

const deviceNotFound = () =>
  new ServiceError("NOT_FOUND", "No such device of yours.");

/** What a device is told when its key left it while it signed itself out. */
export const KEY_LEFT_DEVICE =
  "The key of this call moved to another device while it signed out, and still works. Call again to sign that device out.";

const deviceNameTaken = () =>
  nameTakenError("You already have a device with this name.");

const deviceSelect = (now: Date) =>
  ({
    id: true,
    name: true,
    disabledAt: true,
    lastUsedAt: true,
    createdAt: true,
    organization: { select: { id: true, name: true } },
    // At most one key is live: a sign-in replaces the one before.
    authKeys: {
      where: liveAuthKeyWhere(now),
      orderBy: { createdAt: "desc" },
      take: 1,
      select: {
        createdAt: true,
        expiresAt: true,
        permissions: true,
        agentKind: true,
      },
    },
    _count: { select: { agentSessions: { where: liveSessionWhere(now) } } },
  }) satisfies Prisma.IdentitySelect;

type DeviceRow = Prisma.IdentityGetPayload<{
  select: ReturnType<typeof deviceSelect>;
}>;

const toView = (row: DeviceRow, currentDeviceId: string | null): DeviceView => {
  const [key] = row.authKeys;
  const signedIn = key !== undefined && row.disabledAt === null;
  return {
    id: row.id,
    name: row.name,
    organization: row.organization,
    status:
      row.disabledAt !== null
        ? "paused"
        : signedIn
          ? "signed_in"
          : "signed_out",
    agentKind: signedIn ? key.agentKind : null,
    manages: signedIn ? key.permissions.includes("manage") : null,
    signedInAt: signedIn ? key.createdAt : null,
    expiresAt: signedIn ? key.expiresAt : null,
    lastUsedAt: row.lastUsedAt,
    liveSessionCount: row._count.agentSessions,
    current: row.id === currentDeviceId,
    createdAt: row.createdAt,
  };
};

/** The person's devices in the organizations the call reaches, newest first. */
export const listOwnDevices = async (
  owner: DeviceOwner,
  page: PageSlice<Prisma.IdentityWhereInput>,
  now: Date = new Date(),
): Promise<DeviceView[]> => {
  const rows = await db.identity.findMany({
    where: { AND: [page.where, ownDevicesWhere(owner)] },
    orderBy: page.orderBy,
    take: page.take,
    select: deviceSelect(now),
  });
  return rows.map((row) => toView(row, owner.currentDeviceId));
};

/** One of the person's devices. `NOT_FOUND` when it is not theirs. */
export const getOwnDevice = async (
  owner: DeviceOwner,
  id: string,
  now: Date = new Date(),
): Promise<DeviceView> => {
  const row = await db.identity.findFirst({
    where: { ...ownDevicesWhere(owner), id },
    select: deviceSelect(now),
  });
  if (!row) throw deviceNotFound();
  return toView(row, owner.currentDeviceId);
};

/** A device that was written: what its audit row names. */
export interface WrittenDevice {
  id: string;
  name: string;
  organizationId: string;
}

/**
 * Renames one of the person's devices. Its row is locked until the
 * transaction ends, so a rename and a sign-out of one device cannot cross.
 * Another live device of theirs in the same organization with the name is
 * a 409.
 */
export const renameOwnDeviceInTx = async (
  tx: Prisma.TransactionClient,
  owner: DeviceOwner,
  id: string,
  name: string,
): Promise<WrittenDevice & { previousName: string }> => {
  const [held] = await tx.$queryRaw<
    { name: string; organization_id: string }[]
  >`SELECT name, organization_id FROM identities WHERE id = ${id} AND user_id = ${owner.userId} AND organization_id = ANY(${[...owner.organizationIds]}::text[]) AND vault_id IS NULL AND deleted_at IS NULL FOR UPDATE`;
  if (!held) throw deviceNotFound();
  try {
    await tx.identity.update({
      where: {
        id_organizationId: { id, organizationId: held.organization_id },
      },
      data: { name },
    });
  } catch (err) {
    if (isNameTaken(err)) throw deviceNameTaken();
    throw err;
  }
  return {
    id,
    name,
    organizationId: held.organization_id,
    previousName: held.name,
  };
};

/** One device that was signed out, and what went with it. */
interface SignedOutDevice {
  organizationId: string;
  device: { id: string; name: string };
  result: DeletedIdentities;
}

/**
 * Signs out the person's devices that `which` names: one by its id, or all
 * of them in the organizations the call reaches. Each is deleted on its
 * own (`deleteIdentitiesInTx`), so what went with it is its own: its key
 * is revoked and its agent sessions end, in this transaction.
 *
 * The person's devices lock of each organization is taken first, in one
 * fixed order, and the devices are read after: a sign-in that crosses this
 * either came first (its device goes too) or comes after, and two calls
 * that take several locks never wait on each other in a circle.
 * `NOT_FOUND` when one device was named and is not theirs, or is gone.
 */
const signOutOwnDevicesInTx = async (
  tx: Prisma.TransactionClient,
  owner: DeviceOwner,
  which: { id: string } | "all",
  now: Date,
): Promise<SignedOutDevice[]> => {
  const organizationIds =
    which === "all"
      ? [...owner.organizationIds].sort()
      : await deviceOrganizationOf(tx, owner, which.id);
  for (const organizationId of organizationIds) {
    await lockDevicesOf(tx, { organizationId, userId: owner.userId });
  }
  const devices = await tx.identity.findMany({
    where: {
      ...ownDevicesWhere({ ...owner, organizationIds }),
      ...(which === "all" ? {} : { id: which.id }),
    },
    select: { id: true, organizationId: true },
  });
  if (which !== "all" && devices.length === 0) throw deviceNotFound();
  const signedOut: SignedOutDevice[] = [];
  for (const { id, organizationId } of devices) {
    const result = await deleteIdentitiesInTx(
      tx,
      organizationId,
      { id, userId: owner.userId, vaultId: null },
      now,
      "device_signed_out",
    );
    const [device] = result.deleted;
    if (device) signedOut.push({ organizationId, device, result });
  }
  return signedOut;
};

/** The person who signs devices out, and from where. */
export interface SignOutActor {
  userId: string;
  userEmail: string;
  /** `device`: the device signed itself out with its own key. */
  via: "person" | "device";
}

/**
 * Signs devices out (`signOutOwnDevicesInTx`) with one audit row a device,
 * in the same transaction: fail closed, so no device goes without its row.
 * The row names the person, also when the device signed itself out
 * (`via: "device"`): a device acts for its person. Then the gateway is
 * told, after the commit, once for each organization: a device has no
 * vault, and an organization's flush covers every vault where one of its
 * sessions ended. Answers how many devices were signed out.
 *
 * A device that signs itself out (`via: "device"`) calls with its own key,
 * so its sign-out revokes that key. One that revoked none is refused with
 * `CONFLICT` and undone: a claim moved the key to its person's device
 * after the call was let in as the old one, and the key works on. So the
 * answer never says a key stopped that did not, whichever of the two came
 * first. The call made again is let in as the person's device.
 */
export const signOutDevices = async (
  owner: DeviceOwner,
  which: { id: string } | "all",
  actor: SignOutActor,
  now: Date = new Date(),
): Promise<number> => {
  const signedOut = await db.$transaction(async (tx) => {
    const out = await signOutOwnDevicesInTx(tx, owner, which, now);
    if (
      actor.via === "device" &&
      out.every(({ result }) => result.revokedAuthKeyCount === 0)
    ) {
      throw new ServiceError("CONFLICT", KEY_LEFT_DEVICE);
    }
    for (const { organizationId, device, result } of out) {
      await writeAuditRowOrThrow(tx, {
        organizationId,
        userId: actor.userId,
        userEmail: actor.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.DEVICE,
        status: AUDIT_STATUS.SUCCESS,
        source: AUDIT_SOURCE.API,
        // Ids and names only.
        metadata: {
          deviceId: device.id,
          name: device.name,
          via: actor.via,
          revokedKeys: result.revokedAuthKeyCount,
          endedSessions: result.endedSessionCount,
        },
      });
    }
    return out;
  });
  const organizationIds = new Set(signedOut.map((out) => out.organizationId));
  await Promise.all(
    [...organizationIds].map((organizationId) =>
      flushGatewayCache({ organizationId }),
    ),
  );
  return signedOut.length;
};

/** The organization of one of the person's devices, as a list of one. */
const deviceOrganizationOf = async (
  tx: Prisma.TransactionClient,
  owner: DeviceOwner,
  id: string,
): Promise<string[]> => {
  const row = await tx.identity.findFirst({
    where: { ...ownDevicesWhere(owner), id },
    select: { organizationId: true },
  });
  if (!row) throw deviceNotFound();
  return [row.organizationId];
};

// ── Sign-in ──────────────────────────────────────────────────────────────

/** What a sign-in asked for, as the terminal said it. Hints only. */
export interface DeviceSignIn {
  organizationId: string;
  userId: string;
  /** The device the terminal says it already is. Never a credential. */
  deviceId: string | null;
  /** What the terminal calls itself. A label for a new device. */
  deviceName: string | null;
  /** Which agent ran `onecli login`. A label only. */
  agentKind: string | null;
  /** `onecli login --use-only`: the key only starts agent sessions. */
  useOnly: boolean;
  /**
   * When the key ends, where it is not 90 days from now: an unclaimed
   * account's key ends with the account.
   */
  keyExpiresAt?: Date;
}

/** What a sign-in made: what its hand-off and audit rows name. */
export interface SignedInDevice {
  /** `made`: this sign-in made the device. */
  device: { id: string; name: string; made: boolean };
  key: { id: string; name: string; expiresAt: Date };
  /** The device key itself. Handed out once, never stored as it is. */
  token: string;
  /** The id inside the token. Safe to log. */
  tokenId: string;
  manages: boolean;
  /** The device's earlier keys, which this sign-in replaced. */
  replacedKeyCount: number;
}

/**
 * The person's device this sign-in is for. The one the terminal named is
 * kept only when it is a live device of this person in this organization
 * that is not paused. Any other id (another person's, another
 * organization's, a machine, a deleted or paused device, one that never
 * was) reads as no id, with nothing said about it, and a new device is
 * made: the id is a hint, never a credential. A paused device is never
 * signed in again: pausing a device was taken away, so nobody can turn one
 * on, and a new device takes its place.
 *
 * A kept device's row is locked until the transaction ends. The caller
 * holds the person's devices lock, so the name read here is still free at
 * the insert.
 */
const keepOrMakeDeviceInTx = async (
  tx: Prisma.TransactionClient,
  signIn: Pick<
    DeviceSignIn,
    "organizationId" | "userId" | "deviceId" | "deviceName"
  >,
): Promise<SignedInDevice["device"]> => {
  const { organizationId, userId } = signIn;
  if (signIn.deviceId) {
    const [kept] = await tx.$queryRaw<
      { id: string; name: string }[]
    >`SELECT id, name FROM identities WHERE id = ${signIn.deviceId} AND organization_id = ${organizationId} AND user_id = ${userId} AND vault_id IS NULL AND deleted_at IS NULL AND disabled_at IS NULL FOR UPDATE`;
    if (kept) return { ...kept, made: false };
  }
  const name = await firstUntakenName(
    signIn.deviceName ?? DEFAULT_DEVICE_NAME,
    MAX_IDENTITY_NAME_LENGTH,
    async (name) =>
      (await tx.identity.count({
        where: { organizationId, userId, name, deletedAt: null },
      })) > 0,
  );
  if (!name) {
    throw new ServiceError(
      "CONFLICT",
      "Too many devices with this name. Sign some out, then try again.",
    );
  }
  try {
    const made = await tx.identity.create({
      data: { organizationId, userId, name, createdByUserId: userId },
      select: { id: true, name: true },
    });
    return { ...made, made: true };
  } catch (err) {
    // A guard only: under the person's devices lock no other sign-in can
    // take the name between the read and the insert.
    if (isNameTaken(err)) {
      throw new ServiceError("CONFLICT", "Try the sign-in again.");
    }
    throw err;
  }
};

/**
 * Signs a device in: keeps or makes the person's device, revokes its
 * earlier keys, and makes its one device key (90 days unless the sign-in
 * names an end, `manage` unless the terminal asked `--use-only`). The
 * sessions the earlier keys started keep running: they end when they run
 * out or when the device is signed out.
 * Takes the person's devices lock first, so two sign-ins of one person run
 * one after the other and each finds the names and keys the other left.
 */
export const signInDeviceInTx = async (
  tx: Prisma.TransactionClient,
  signIn: DeviceSignIn,
  now: Date,
): Promise<SignedInDevice> => {
  const { organizationId, userId } = signIn;
  await lockDevicesOf(tx, { organizationId, userId });
  const device = await keepOrMakeDeviceInTx(tx, signIn);
  const replacedKeyCount = device.made
    ? 0
    : await revokeAuthKeysOfIdentitiesInTx(
        tx,
        organizationId,
        [device.id],
        now,
      );
  const permissions: KeyPermission[] = signIn.useOnly ? [] : ["manage"];
  const made = makeCredential("device");
  // A device key always ends.
  const expiresAt = signIn.keyExpiresAt ?? keyEndsAt(DEVICE_KEY_DAYS, now);
  const key = await tx.identityAuthKey.create({
    data: {
      organizationId,
      identityId: device.id,
      tokenId: made.tokenId,
      secretHash: made.secretHash,
      name: DEVICE_KEY_NAME,
      expiresAt,
      permissions,
      agentKind: signIn.agentKind,
      createdByUserId: userId,
      createdByKeyId: null,
    },
    select: { id: true, name: true },
  });
  return {
    device,
    key: { ...key, expiresAt },
    token: made.token,
    tokenId: made.tokenId,
    manages: !signIn.useOnly,
    replacedKeyCount,
  };
};

/** A person's claim of the device key an agent's sign-up made. */
export interface DeviceKeyClaim {
  /** The key, by its token's id, and the unclaimed organization it is in
   *  until now. */
  keyTokenId: string;
  fromOrganizationId: string;
  /** The person who claims, and the organization they claim into. */
  organizationId: string;
  userId: string;
  /** What the agent calls its machine. A label for the new device. */
  deviceName: string | null;
  /** The key may manage as its person, as one from `onecli login` may. */
  manage: boolean;
}

/** What a claim made and moved: what its answer and audit rows name. */
export type ClaimedDeviceKey = Pick<
  SignedInDevice,
  "device" | "key" | "manages"
>;

/**
 * Claims a sign-up's device key for a person: makes their device, as a
 * sign-in does, and moves the key's row onto it, with 90 days from now and
 * the right to manage or not. No key is made and none is replaced: the
 * token the agent holds is the same, and from this write it is a key of
 * this person's device in their organization. Takes the person's devices
 * lock, as a sign-in does.
 *
 * `null` when the key is not a live key of the unclaimed organization any
 * more (the agent signed it out). The caller then throws, so the device
 * made above is rolled back with its transaction.
 */
export const claimDeviceKeyInTx = async (
  tx: Prisma.TransactionClient,
  claim: DeviceKeyClaim,
  now: Date,
): Promise<ClaimedDeviceKey | null> => {
  const { organizationId, userId, manage } = claim;
  await lockDevicesOf(tx, { organizationId, userId });
  const device = await keepOrMakeDeviceInTx(tx, {
    organizationId,
    userId,
    deviceId: null,
    deviceName: claim.deviceName,
  });
  const permissions: KeyPermission[] = manage ? ["manage"] : [];
  const expiresAt = keyEndsAt(DEVICE_KEY_DAYS, now);
  const [key] = await tx.identityAuthKey.updateManyAndReturn({
    where: {
      tokenId: claim.keyTokenId,
      organizationId: claim.fromOrganizationId,
      revokedAt: null,
      expiresAt: { gt: now },
    },
    data: {
      organizationId,
      identityId: device.id,
      permissions,
      expiresAt,
      createdByUserId: userId,
    },
    select: { id: true, name: true },
  });
  return key ? { device, key: { ...key, expiresAt }, manages: manage } : null;
};
