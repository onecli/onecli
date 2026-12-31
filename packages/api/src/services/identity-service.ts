import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { keyAllows } from "../providers/types";
import type { AuthContext } from "../providers/types";
import { firstUntakenName } from "../lib/free-name";
import { isNameTaken } from "../lib/key-rules";
import { shownPerson } from "../lib/person-name";
import { endSessionsOfIdentitiesInTx } from "./agent-session-end";
import type { EndedSessions, SessionEndReason } from "./agent-session-end";
import { liveSessionWhere } from "./agent-session-live";
import { liveAuthKeyWhere } from "../lib/auth-key-life";
import { revokeAuthKeysOfIdentitiesInTx } from "./auth-key-service";
import { ServiceError, nameTakenError } from "./errors";
import { identityOwnerOf } from "./identity-auth";
import type { IdentityPrincipal } from "./identity-auth";
import { activeMembershipWhere } from "./organization-service";
import { assertVaultAccess, usableVaultsWhere } from "./vault-service";
import type { PageSlice } from "./vault-service";
import {
  cannotManageVault,
  manageableVaults,
  requireWorkspaceManagement,
} from "./workspace-management-guard";

/**
 * Identities: what holds a key and starts agent sessions. Two kinds.
 *
 * - A machine identity belongs to one vault, reaches that vault, and holds
 *   auth keys (`oc_auth_...`). It is made, read and changed here, by the
 *   people who can use its vault.
 * - A device belongs to one person in one organization, reaches what that
 *   person can use, and holds one device key (`oc_device_...`). Only
 *   `onecli login` makes one, and only its person reads and signs it out
 *   (`device-service.ts`). Nothing here reads a device: on the machine
 *   routes a device's id is `NOT_FOUND`.
 *
 * Every query names the caller's organization in its own `where`, and the
 * vault beside it. A machine of another organization, and one the caller
 * cannot reach, are `NOT_FOUND`: one answer, so neither can be told from a
 * machine that does not exist. A deleted identity is not read here at all:
 * its row stays only so a session can still name it.
 *
 * Who may read a machine: whoever can use its vault. Who may change it
 * (`mayChangeMachines`): whoever manages its vault.
 */

export const MAX_IDENTITY_NAME_LENGTH = 64;
export const MAX_IDENTITY_DESCRIPTION_LENGTH = 200;

export const IDENTITY_KINDS = ["machine", "device"] as const;
export type IdentityKind = (typeof IDENTITY_KINDS)[number];

/** The person or API key making the call, as the identity rules read them. */
export type IdentityCaller = Pick<
  AuthContext,
  "userId" | "organizationId" | "scope" | "workspaceId" | "permissions"
>;

export interface MachineView {
  id: string;
  name: string;
  description: string | null;
  vaultId: string;
  paused: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
  /** Auth keys neither revoked nor run out. */
  authKeyCount: number;
  /** Its agent sessions that are not over. */
  liveSessionCount: number;
  /**
   * Names only: never a key's id. `left`: the person who made it is no
   * longer an active member of the organization. The machine works on:
   * it belongs to its vault, not to them.
   */
  createdBy: { person: string | null; keyName: string | null; left: boolean };
  /** Whether the caller may rename, pause, turn on and delete it. */
  canChange: boolean;
}

/** A machine, as the routes under one machine name it. */
export interface ReadableMachine {
  id: string;
  organizationId: string;
  name: string;
  vaultId: string;
}

const machineSelect = (now: Date) =>
  ({
    id: true,
    organizationId: true,
    vaultId: true,
    name: true,
    description: true,
    disabledAt: true,
    createdAt: true,
    lastUsedAt: true,
    createdByUserId: true,
    createdByKeyId: true,
    _count: {
      select: {
        authKeys: { where: liveAuthKeyWhere(now) },
        agentSessions: { where: liveSessionWhere(now) },
      },
    },
  }) satisfies Prisma.IdentitySelect;

type MachineRow = Prisma.IdentityGetPayload<{
  select: ReturnType<typeof machineSelect>;
}>;

/** A live machine of the caller's organization, by its id. */
const liveMachine = (caller: IdentityCaller, id: string) =>
  ({
    id,
    organizationId: caller.organizationId,
    deletedAt: null,
    vaultId: { not: null },
  }) satisfies Prisma.IdentityWhereInput;

const MACHINE_NAME_TAKEN =
  "A machine identity with this name already exists on this vault.";

export const machineNotFound = () =>
  new ServiceError("NOT_FOUND", "Machine identity not found.");

const nameTaken = () => nameTakenError(MACHINE_NAME_TAKEN);

// ── Who may read and change ──────────────────────────────────────────────

/** Whether the caller can use this vault of their own organization. */
const reachesVault = async (
  caller: IdentityCaller,
  vaultId: string,
): Promise<boolean> =>
  (await db.workspace.count({
    where: {
      AND: [
        await usableVaultsWhere(caller),
        { id: vaultId, organizationId: caller.organizationId },
      ],
    },
  })) > 0;

/**
 * Which of these machines the caller may change: rename, pause, turn on and
 * delete, and make and revoke their auth keys. The one place that decides
 * it: every write asks it, and the Machine answer's `canChange` is its
 * answer, so the field and the 403 cannot disagree.
 *
 * A key that does not hold `manage` changes none. Otherwise: whoever
 * manages the machine's vault (`manageableVaults`). The rows are of the
 * caller's organization, which the caller has checked.
 */
const mayChangeMachines = async (
  caller: IdentityCaller,
  rows: readonly { id: string; organizationId: string; vaultId: string }[],
): Promise<ReadonlySet<string>> => {
  if (caller.permissions && !keyAllows(caller.permissions, "manage")) {
    return new Set();
  }
  const inOrg = rows.filter(
    (row) => row.organizationId === caller.organizationId,
  );
  const managed = await manageableVaults(
    caller,
    [...new Set(inOrg.map((row) => row.vaultId))].map((id) => ({
      id,
      organizationId: caller.organizationId,
    })),
  );
  return new Set(
    inOrg.filter((row) => managed.has(row.vaultId)).map((row) => row.id),
  );
};

// ── Reads ────────────────────────────────────────────────────────────────

/**
 * Who made these machines, by name, and which of those people are still
 * active members: one read of people, one of memberships, one of keys.
 */
const creatorsOf = async (
  organizationId: string,
  rows: readonly MachineRow[],
) => {
  const idsOf = (pick: (row: MachineRow) => string | null) => [
    ...new Set(rows.map(pick).filter((id): id is string => id !== null)),
  ];
  const userIds = idsOf((row) => row.createdByUserId);
  const keyIds = idsOf((row) => row.createdByKeyId);
  const [users, members, keys] = await Promise.all([
    userIds.length === 0
      ? []
      : db.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true },
        }),
    userIds.length === 0
      ? []
      : db.organizationMember.findMany({
          where: {
            organizationId,
            userId: { in: userIds },
            ...activeMembershipWhere,
          },
          select: { userId: true },
        }),
    keyIds.length === 0
      ? []
      : db.managingKey.findMany({
          where: { id: { in: keyIds }, organizationId },
          select: { id: true, name: true },
        }),
  ]);
  return {
    people: new Map(users.map((user) => [user.id, shownPerson(user)])),
    members: new Set(members.map((member) => member.userId)),
    keyNames: new Map(keys.map((key) => [key.id, key.name])),
  };
};

/** The views of these machine rows of the caller's organization. */
const toViews = async (
  caller: IdentityCaller,
  rows: readonly MachineRow[],
): Promise<MachineView[]> => {
  const machines = rows.flatMap((row) =>
    row.vaultId === null ? [] : [{ ...row, vaultId: row.vaultId }],
  );
  const [creators, changeable] = await Promise.all([
    creatorsOf(caller.organizationId, machines),
    mayChangeMachines(caller, machines),
  ]);
  return machines.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    vaultId: row.vaultId,
    paused: row.disabledAt !== null,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt,
    authKeyCount: row._count.authKeys,
    liveSessionCount: row._count.agentSessions,
    createdBy: {
      person: row.createdByUserId
        ? (creators.people.get(row.createdByUserId) ?? null)
        : null,
      keyName: row.createdByKeyId
        ? (creators.keyNames.get(row.createdByKeyId) ?? null)
        : null,
      left:
        row.createdByUserId !== null &&
        !creators.members.has(row.createdByUserId),
    },
    canChange: changeable.has(row.id),
  }));
};

export const getMachine = async (
  caller: IdentityCaller,
  id: string,
  now: Date = new Date(),
): Promise<MachineView> => {
  const row = await db.identity.findFirst({
    where: liveMachine(caller, id),
    select: machineSelect(now),
  });
  if (!row?.vaultId || !(await reachesVault(caller, row.vaultId))) {
    throw machineNotFound();
  }
  const [view] = await toViews(caller, [row]);
  if (!view) throw machineNotFound();
  return view;
};

/**
 * The machine, when the caller may read it. `NOT_FOUND` otherwise. For the
 * routes under one machine.
 */
export const readableMachine = async (
  caller: IdentityCaller,
  id: string,
): Promise<ReadableMachine> => {
  const row = await db.identity.findFirst({
    where: liveMachine(caller, id),
    select: { id: true, organizationId: true, name: true, vaultId: true },
  });
  if (!row?.vaultId || !(await reachesVault(caller, row.vaultId))) {
    throw machineNotFound();
  }
  return { ...row, vaultId: row.vaultId };
};

/**
 * The machine, when the caller may change it. `NOT_FOUND` when they cannot
 * read it, `FORBIDDEN` when they can read it and may not change it.
 */
export const changeableMachine = async (
  caller: IdentityCaller,
  id: string,
): Promise<ReadableMachine> => {
  const machine = await readableMachine(caller, id);
  if (!(await mayChangeMachines(caller, [machine])).has(machine.id)) {
    throw cannotManageVault();
  }
  return machine;
};

/**
 * Refuses a filter by an identity the caller may not name: a machine they
 * cannot read, or a device that is not their own. `NOT_FOUND` either way.
 */
export const assertMayFilterByIdentity = async (
  caller: IdentityCaller,
  id: string,
): Promise<void> => {
  const ownDevice = await db.identity.count({
    where: {
      id,
      organizationId: caller.organizationId,
      userId: caller.userId,
      vaultId: null,
      deletedAt: null,
    },
  });
  if (ownDevice > 0) return;
  await readableMachine(caller, id);
};

/**
 * One vault's machine identities, newest first. As every list under a
 * vault: a vault of another organization is not found, and one of yours
 * that you cannot use is refused.
 */
export const listVaultMachines = async (
  caller: IdentityCaller,
  vaultId: string,
  page: PageSlice<Prisma.IdentityWhereInput>,
  now: Date = new Date(),
): Promise<MachineView[]> => {
  await assertVaultAccess(caller, vaultId);
  const { organizationId } = caller;
  const rows = await db.identity.findMany({
    where: { AND: [page.where, { organizationId, vaultId, deletedAt: null }] },
    orderBy: page.orderBy,
    take: page.take,
    select: machineSelect(now),
  });
  return toViews(caller, rows);
};

/** What an identity reads of itself: it, its organization, and its key. */
export interface OwnIdentity {
  identity: {
    id: string;
    kind: IdentityKind;
    name: string;
    vaultId: string | null;
  };
  organization: { id: string; name: string; slug: string | null };
  /** `expiresAt` null: a machine's key with no end. */
  key: { id: string; name: string; expiresAt: Date | null };
}

/**
 * An identity reads itself (a machine, or a device), its organization and
 * the key that called. `NOT_FOUND` when any of the three is gone since its
 * key was checked.
 */
export const getOwnIdentity = async (
  principal: Pick<
    IdentityPrincipal,
    "identityId" | "organizationId" | "authKeyId"
  >,
): Promise<OwnIdentity> => {
  const { identityId, organizationId, authKeyId } = principal;
  const [row, organization, key] = await Promise.all([
    db.identity.findFirst({
      where: { id: identityId, organizationId, deletedAt: null },
      select: { id: true, name: true, vaultId: true, userId: true },
    }),
    db.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, name: true, slug: true },
    }),
    db.identityAuthKey.findFirst({
      where: { id: authKeyId, identityId, organizationId },
      select: { id: true, name: true, expiresAt: true },
    }),
  ]);
  const owner = row ? identityOwnerOf(row) : null;
  if (!row || !owner || !organization || !key) {
    throw new ServiceError("NOT_FOUND", "Identity not found.");
  }
  return {
    identity: {
      id: row.id,
      kind: owner.kind,
      name: row.name,
      vaultId: owner.kind === "machine" ? owner.vaultId : null,
    },
    organization,
    key,
  };
};

// ── Writes ───────────────────────────────────────────────────────────────

/**
 * Checks the caller may make a machine on this vault: it is in their
 * organization and they manage it. `NOT_FOUND` for another organization's
 * vault, `FORBIDDEN` for one of theirs they do not manage.
 */
export const assertMayAddMachine = async (
  caller: IdentityCaller,
  vaultId: string,
): Promise<void> => {
  await assertVaultAccess(caller, vaultId);
  await requireWorkspaceManagement(caller, vaultId);
};

export interface NewMachineInput {
  organizationId: string;
  vaultId: string;
  name: string;
  description: string | null;
  createdByUserId: string;
  /** The API key the call was made with, when one was. */
  createdByKeyId: string | null;
}

/** An identity that was written: what its audit row names. */
export interface WrittenIdentity {
  id: string;
  name: string;
  /** Set for a machine, so its audit row carries the vault. */
  vaultId: string | null;
}

/**
 * The first free name for a new machine on this vault: `base`, else
 * `base (2)`, ... The insert's unique key still guards a name taken in
 * between: a 409, as for any name.
 */
export const freeMachineNameInTx = async (
  tx: Prisma.TransactionClient,
  vaultId: string,
  base: string,
): Promise<string> => {
  const name = await firstUntakenName(
    base,
    MAX_IDENTITY_NAME_LENGTH,
    async (name) =>
      (await tx.identity.count({
        where: { vaultId, name, deletedAt: null },
      })) > 0,
  );
  if (!name) throw nameTaken();
  return name;
};

/**
 * Makes a machine identity. The caller has checked `assertMayAddMachine`.
 * A live machine of the same name on the vault is a 409.
 */
export const createMachineInTx = async (
  tx: Prisma.TransactionClient,
  input: NewMachineInput,
): Promise<WrittenIdentity> => {
  try {
    return await tx.identity.create({
      data: {
        organizationId: input.organizationId,
        vaultId: input.vaultId,
        name: input.name,
        description: input.description || null,
        createdByUserId: input.createdByUserId,
        createdByKeyId: input.createdByKeyId,
      },
      select: { id: true, name: true, vaultId: true },
    });
  } catch (err) {
    if (isNameTaken(err)) throw nameTaken();
    throw err;
  }
};

export interface MachineChange {
  name?: string;
  /** null or empty: no description. */
  description?: string | null;
  /** true: paused now. false: turned on again. */
  paused?: boolean;
}

/**
 * Changes a live machine's name, description or pause. The caller has
 * checked `changeableMachine`. Its row is locked until the transaction
 * ends, so a change and a delete of one machine cannot cross. `NOT_FOUND`
 * when it was deleted meanwhile. A pause keeps its first time: pausing a
 * paused machine changes nothing. `previousName` and `wasPaused` are what
 * the locked row held, so two changes that cross each record the other.
 * A change that sets no field writes nothing and answers the locked row.
 */
export const changeMachineInTx = async (
  tx: Prisma.TransactionClient,
  machine: { id: string; organizationId: string },
  change: MachineChange,
  now: Date,
): Promise<
  WrittenIdentity & {
    previousName: string;
    paused: boolean;
    wasPaused: boolean;
  }
> => {
  const { id, organizationId } = machine;
  const [held] = await tx.$queryRaw<
    { name: string; vault_id: string | null; disabled_at: Date | null }[]
  >`SELECT name, vault_id, disabled_at FROM identities WHERE id = ${id} AND organization_id = ${organizationId} AND vault_id IS NOT NULL AND deleted_at IS NULL FOR UPDATE`;
  if (!held) throw machineNotFound();
  const wasPaused = held.disabled_at !== null;
  const disabledAt =
    change.paused === undefined
      ? undefined
      : change.paused
        ? (held.disabled_at ?? now)
        : null;
  const data: Prisma.IdentityUpdateManyMutationInput = {
    ...(change.name !== undefined ? { name: change.name } : {}),
    ...(change.description !== undefined
      ? { description: change.description || null }
      : {}),
    ...(disabledAt !== undefined ? { disabledAt } : {}),
  };
  if (Object.keys(data).length === 0) {
    return {
      id,
      name: held.name,
      vaultId: held.vault_id,
      previousName: held.name,
      paused: wasPaused,
      wasPaused,
    };
  }
  try {
    const [row] = await tx.identity.updateManyAndReturn({
      where: { id, organizationId, deletedAt: null },
      data,
      select: { id: true, name: true, vaultId: true, disabledAt: true },
    });
    if (!row) throw machineNotFound();
    return {
      id: row.id,
      name: row.name,
      vaultId: row.vaultId,
      previousName: held.name,
      paused: row.disabledAt !== null,
      wasPaused,
    };
  } catch (err) {
    if (isNameTaken(err)) throw nameTaken();
    throw err;
  }
};

/** An identity that was deleted. */
export interface DeletedIdentity extends WrittenIdentity {
  /** Set for a device: its person. */
  userId: string | null;
}

/** What a delete took with it. */
export interface DeletedIdentities extends EndedSessions {
  deleted: DeletedIdentity[];
  revokedAuthKeyCount: number;
}

/**
 * Deletes every live identity of one organization that `where` selects:
 * the ONE write that deletes an identity, a machine or a device. Its keys
 * are revoked and the sessions it started are ended in this transaction,
 * each session with its own audit row, so nothing an identity holds or
 * started outlives it. The row stays, marked deleted, so its sessions can
 * still name it.
 */
export const deleteIdentitiesInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  where: Prisma.IdentityWhereInput,
  now: Date,
  reason: Extract<
    SessionEndReason,
    "identity_deleted" | "member_removed" | "device_signed_out"
  >,
): Promise<DeletedIdentities> => {
  const deleted = await tx.identity.updateManyAndReturn({
    where: { AND: [where, { organizationId, deletedAt: null }] },
    data: { deletedAt: now },
    select: { id: true, name: true, vaultId: true, userId: true },
  });
  const ids = deleted.map((identity) => identity.id);
  const revokedAuthKeyCount = await revokeAuthKeysOfIdentitiesInTx(
    tx,
    organizationId,
    ids,
    now,
  );
  const ended = await endSessionsOfIdentitiesInTx(
    tx,
    organizationId,
    ids,
    now,
    reason,
  );
  return { deleted, revokedAuthKeyCount, ...ended };
};

/**
 * Deletes one machine. The caller has checked `changeableMachine`.
 * `NOT_FOUND` when it was deleted meanwhile.
 */
export const deleteMachineInTx = async (
  tx: Prisma.TransactionClient,
  machine: { id: string; organizationId: string },
  now: Date,
): Promise<DeletedIdentities & { identity: DeletedIdentity }> => {
  const result = await deleteIdentitiesInTx(
    tx,
    machine.organizationId,
    { id: machine.id, vaultId: { not: null } },
    now,
    "identity_deleted",
  );
  const [gone] = result.deleted;
  if (!gone) throw machineNotFound();
  return { ...result, identity: gone };
};

/**
 * Removes a person's devices in one organization, and only devices: the
 * person left it. A deleted account comes here the same way, once for each
 * organization the person is removed from. Their device keys are revoked
 * and their sessions ended in this transaction. The caller tells the
 * gateway after its commit.
 */
export const removeDevicesInTx = async (
  tx: Prisma.TransactionClient,
  leaver: { organizationId: string; userId: string },
  now: Date,
): Promise<DeletedIdentities> =>
  deleteIdentitiesInTx(
    tx,
    leaver.organizationId,
    { userId: leaver.userId, vaultId: null },
    now,
    "member_removed",
  );
