import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { keyAllows } from "../providers/types";
import type { AuthContext } from "../providers/types";
import {
  roleAtLeast,
  roleOf,
  usableVaultsWhere as personVaultsWhere,
  usersWhoCanUseVault,
} from "../providers/access-check";
import { isNameTaken } from "../lib/key-rules";
import { shownPerson } from "../lib/person-name";
import { endSessionsOfIdentitiesInTx } from "./agent-session-end";
import type { EndedSessions, SessionEndReason } from "./agent-session-end";
import { liveSessionWhere } from "./agent-session-live";
import {
  liveAuthKeyWhere,
  revokeAuthKeysOfIdentitiesInTx,
} from "./auth-key-service";
import { ServiceError, nameTakenError } from "./errors";
import { identityOwnerOf } from "./identity-auth";
import type { IdentityOwner, IdentityPrincipal } from "./identity-auth";
import { assertVaultAccess, usableVaultsWhere } from "./vault-service";
import type { PageSlice } from "./vault-service";
import {
  cannotManageVault,
  manageableVaults,
  requireWorkspaceManagement,
} from "./workspace-management-guard";

/**
 * Identities: what holds auth keys and starts agent sessions. Two kinds.
 * A vault's identity belongs to one vault and reaches that vault. A
 * computer belongs to one person in one organization and reaches what that
 * person can use. Only `onecli login` makes a computer: no function here
 * does.
 *
 * Every query names the caller's organization in its own `where`, and the
 * vault or the person beside it. An identity of another organization, and
 * one the caller cannot reach, are `NOT_FOUND`: one answer, so neither can
 * be told from an identity that does not exist. A deleted identity is not
 * read here at all: its row stays only so a session can still name it.
 *
 * Who may read:
 * - a vault's identity: whoever can use the vault.
 * - a computer: its person, an organization admin, and whoever can use a
 *   vault its person can use. A key made for one workspace reads a
 *   computer only that last way, through its one workspace.
 * Who may change (`mayChangeIdentity`):
 * - a vault's identity: whoever manages the vault.
 * - a computer: its person, or an organization admin.
 */

export const MAX_IDENTITY_NAME_LENGTH = 64;
export const MAX_IDENTITY_DESCRIPTION_LENGTH = 200;

export const IDENTITY_KINDS = ["vault", "computer"] as const;
export type IdentityKind = (typeof IDENTITY_KINDS)[number];

/** The person or API key making the call, as the identity rules read them. */
export type IdentityCaller = Pick<
  AuthContext,
  "userId" | "organizationId" | "scope" | "workspaceId" | "permissions"
>;

export interface IdentityView {
  id: string;
  kind: IdentityKind;
  name: string;
  description: string | null;
  /** Set for a vault's identity. */
  vaultId: string | null;
  /** Set for a computer: its person. */
  owner: { id: string; name: string; email: string } | null;
  paused: boolean;
  createdAt: Date;
  lastUsedAt: Date | null;
  /** Auth keys neither revoked nor run out. */
  authKeyCount: number;
  /** Its agent sessions that are not over. */
  liveSessionCount: number;
  /** Names only: never a key's id. */
  createdBy: { person: string | null; keyName: string | null };
  /** Whether the caller may rename, pause, turn on and delete it. */
  canChange: boolean;
}

const identitySelect = (now: Date) =>
  ({
    id: true,
    organizationId: true,
    vaultId: true,
    userId: true,
    name: true,
    description: true,
    disabledAt: true,
    createdAt: true,
    lastUsedAt: true,
    createdByUserId: true,
    createdByKeyId: true,
    user: { select: { id: true, name: true, email: true } },
    _count: {
      select: {
        authKeys: { where: liveAuthKeyWhere(now) },
        agentSessions: { where: liveSessionWhere(now) },
      },
    },
  }) satisfies Prisma.IdentitySelect;

type IdentityRow = Prisma.IdentityGetPayload<{
  select: ReturnType<typeof identitySelect>;
}>;

/** What of an identity's row says who may read and change it. */
type OwnedRow = Pick<
  IdentityRow,
  "id" | "organizationId" | "vaultId" | "userId"
>;

/** What the routes under one identity read of it: no counts. */
const gateSelect = {
  id: true,
  organizationId: true,
  vaultId: true,
  userId: true,
  name: true,
} as const satisfies Prisma.IdentitySelect;

const IDENTITY_NAME_TAKEN = "An identity with this name already exists here.";

const identityNotFound = () =>
  new ServiceError("NOT_FOUND", "Identity not found.");

const nameTaken = () => nameTakenError(IDENTITY_NAME_TAKEN);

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

/** Whether the caller can use a vault this person can use too. */
const sharesAVaultWith = async (
  caller: IdentityCaller,
  userId: string,
): Promise<boolean> => {
  const { organizationId } = caller;
  const role = await roleOf(userId, organizationId);
  if (role === null) return false;
  return (
    (await db.workspace.count({
      where: {
        AND: [
          await usableVaultsWhere(caller),
          personVaultsWhere(userId, organizationId, role),
          { organizationId },
        ],
      },
    })) > 0
  );
};

const isOrgAdmin = async (caller: IdentityCaller): Promise<boolean> =>
  roleAtLeast(await roleOf(caller.userId, caller.organizationId), "admin");

/** Whether the caller may read this identity of their organization. */
const mayRead = async (
  caller: IdentityCaller,
  row: OwnedRow,
): Promise<boolean> => {
  if (row.organizationId !== caller.organizationId) return false;
  const owner = identityOwnerOf(row);
  if (!owner) return false;
  if (owner.kind === "vault") return reachesVault(caller, owner.vaultId);
  // A key made for one workspace reads a computer only as that workspace
  // shows it: when the computer's person can use the workspace. It gets
  // neither wider view: its own person's computers, or an admin's view of
  // everyone's.
  const pinned = caller.scope === "workspace";
  return (
    (!pinned &&
      (owner.userId === caller.userId || (await isOrgAdmin(caller)))) ||
    (await sharesAVaultWith(caller, owner.userId))
  );
};

/**
 * Which of these identities the caller may change: rename, pause, turn on
 * and delete, and for a vault's identity make and revoke its auth keys. The
 * one place that decides it: every write asks it, and the Identity answer's
 * `canChange` is its answer, so the field and the 403 cannot disagree.
 *
 * - A key that does not hold `manage` changes none.
 * - A vault's identity: whoever manages its vault (`manageableVaults`).
 * - A computer: its person, or an organization admin. Never a key made for
 *   one workspace, which reaches that workspace only.
 *
 * The rows are of the caller's organization, which the caller has checked.
 */
const mayChangeIdentity = async (
  caller: IdentityCaller,
  rows: readonly OwnedRow[],
): Promise<ReadonlySet<string>> => {
  if (caller.permissions && !keyAllows(caller.permissions, "manage")) {
    return new Set();
  }
  const inOrg = rows.filter(
    (row) => row.organizationId === caller.organizationId,
  );
  const owners = inOrg.map((row) => ({ row, owner: identityOwnerOf(row) }));
  const vaultIds = [
    ...new Set(
      owners.flatMap(({ owner }) =>
        owner?.kind === "vault" ? [owner.vaultId] : [],
      ),
    ),
  ];
  const computers = owners.some(({ owner }) => owner?.kind === "computer");
  const [managed, admin] = await Promise.all([
    manageableVaults(
      caller,
      vaultIds.map((id) => ({ id, organizationId: caller.organizationId })),
    ),
    computers ? isOrgAdmin(caller) : false,
  ]);
  const changeable = new Set<string>();
  for (const { row, owner } of owners) {
    if (!owner) continue;
    const may =
      owner.kind === "vault"
        ? managed.has(owner.vaultId)
        : caller.scope !== "workspace" &&
          (owner.userId === caller.userId || admin);
    if (may) changeable.add(row.id);
  }
  return changeable;
};

// ── Reads ────────────────────────────────────────────────────────────────

/** Who made these identities, by name: one read of people, one of keys. */
const creatorsOf = async (
  organizationId: string,
  rows: readonly IdentityRow[],
) => {
  const idsOf = (pick: (row: IdentityRow) => string | null) => [
    ...new Set(rows.map(pick).filter((id): id is string => id !== null)),
  ];
  const userIds = idsOf((row) => row.createdByUserId);
  const keyIds = idsOf((row) => row.createdByKeyId);
  const [users, keys] = await Promise.all([
    userIds.length === 0
      ? []
      : db.user.findMany({
          where: { id: { in: userIds } },
          select: { id: true, name: true, email: true },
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
    keyNames: new Map(keys.map((key) => [key.id, key.name])),
  };
};

/** Nobody made these, as far as the reader is told. */
const NO_CREATORS: Awaited<ReturnType<typeof creatorsOf>> = {
  people: new Map(),
  keyNames: new Map(),
};

/**
 * The views of these rows of one organization. `caller` null: an identity
 * reads itself. It changes nothing, and it is shown no people, so it is
 * not told who made it.
 */
const toViews = async (
  caller: IdentityCaller | null,
  organizationId: string,
  rows: readonly IdentityRow[],
): Promise<IdentityView[]> => {
  const [creators, changeable] = caller
    ? await Promise.all([
        creatorsOf(organizationId, rows),
        mayChangeIdentity(caller, rows),
      ])
    : [NO_CREATORS, new Set<string>()];
  return rows.flatMap((row) => {
    const owner = identityOwnerOf(row);
    if (!owner) return [];
    return [
      {
        id: row.id,
        kind: owner.kind,
        name: row.name,
        description: row.description,
        vaultId: owner.kind === "vault" ? owner.vaultId : null,
        owner:
          owner.kind === "computer" && row.user
            ? {
                id: row.user.id,
                name: shownPerson(row.user),
                email: row.user.email,
              }
            : null,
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
        },
        canChange: changeable.has(row.id),
      },
    ];
  });
};

/** One live identity of the caller's organization, by its id. */
const liveIdentity = (caller: IdentityCaller, id: string) => ({
  id,
  organizationId: caller.organizationId,
  deletedAt: null,
});

/**
 * The row `read` found, when the caller may read it. `NOT_FOUND` for no
 * row and for a row they may not read, so neither says the id exists.
 */
const readableRow = async <Row extends OwnedRow>(
  caller: IdentityCaller,
  read: Promise<Row | null>,
): Promise<Row> => {
  const row = await read;
  if (!row || !(await mayRead(caller, row))) throw identityNotFound();
  return row;
};

export const getIdentity = async (
  caller: IdentityCaller,
  id: string,
  now: Date = new Date(),
): Promise<IdentityView> => {
  const row = await readableRow(
    caller,
    db.identity.findFirst({
      where: liveIdentity(caller, id),
      select: identitySelect(now),
    }),
  );
  const [view] = await toViews(caller, caller.organizationId, [row]);
  if (!view) throw identityNotFound();
  return view;
};

/** An identity the caller may read, as the routes under it name it. */
export interface ReadableIdentity {
  id: string;
  organizationId: string;
  name: string;
  owner: IdentityOwner;
}

/**
 * The identity, when the caller may read it. `NOT_FOUND` otherwise. For
 * the routes under one identity, and for a list filtered by one.
 */
export const readableIdentity = async (
  caller: IdentityCaller,
  id: string,
): Promise<ReadableIdentity> => {
  const row = await readableRow(
    caller,
    db.identity.findFirst({
      where: liveIdentity(caller, id),
      select: gateSelect,
    }),
  );
  const owner = identityOwnerOf(row);
  if (!owner) throw identityNotFound();
  return {
    id: row.id,
    organizationId: row.organizationId,
    name: row.name,
    owner,
  };
};

/**
 * Refuses a caller who can read this identity and may not change it:
 * `FORBIDDEN`.
 */
export const assertMayChangeIdentity = async (
  caller: IdentityCaller,
  identity: ReadableIdentity,
): Promise<void> => {
  const { id, organizationId, owner } = identity;
  const row: OwnedRow =
    owner.kind === "vault"
      ? { id, organizationId, vaultId: owner.vaultId, userId: null }
      : { id, organizationId, vaultId: null, userId: owner.userId };
  if ((await mayChangeIdentity(caller, [row])).has(id)) return;
  throw owner.kind === "vault"
    ? cannotManageVault()
    : new ServiceError(
        "FORBIDDEN",
        "Only its person or an organization admin can change a computer.",
      );
};

/**
 * The identity, when the caller may change it. `NOT_FOUND` when they
 * cannot read it, `FORBIDDEN` when they can read it and may not change it.
 */
export const changeableIdentity = async (
  caller: IdentityCaller,
  id: string,
): Promise<ReadableIdentity> => {
  const identity = await readableIdentity(caller, id);
  await assertMayChangeIdentity(caller, identity);
  return identity;
};

/**
 * Of the people who hold a computer in this organization, those who can
 * use this vault: one grouped read of the owners, then the access check's
 * answer for all of them.
 */
const computerOwnersWhoCanUse = async (vault: {
  id: string;
  organizationId: string;
}): Promise<string[]> => {
  const owners = await db.identity.groupBy({
    by: ["userId"],
    where: {
      organizationId: vault.organizationId,
      userId: { not: null },
      deletedAt: null,
    },
  });
  const userIds = owners.flatMap((row) => (row.userId ? [row.userId] : []));
  return [...(await usersWhoCanUseVault(vault, userIds))];
};

/**
 * One vault's identities, newest first. `vault`: the identities that belong
 * to it. `computer`: the computers of the people who can use it. As every
 * list under a vault: a vault of another organization is not found, and
 * one of yours that you cannot use is refused.
 */
export const listVaultIdentities = async (
  caller: IdentityCaller,
  vaultId: string,
  kind: IdentityKind,
  page: PageSlice<Prisma.IdentityWhereInput>,
  now: Date = new Date(),
): Promise<IdentityView[]> => {
  await assertVaultAccess(caller, vaultId);
  const { organizationId } = caller;
  const owned: Prisma.IdentityWhereInput =
    kind === "vault"
      ? { vaultId }
      : {
          userId: {
            in: await computerOwnersWhoCanUse({ id: vaultId, organizationId }),
          },
        };
  const rows = await db.identity.findMany({
    where: { AND: [page.where, { organizationId, deletedAt: null }, owned] },
    orderBy: page.orderBy,
    take: page.take,
    select: identitySelect(now),
  });
  return toViews(caller, organizationId, rows);
};

/**
 * The caller's own computers in this organization, newest first. A key
 * made for one workspace reaches that workspace only, and a computer
 * belongs to no workspace: `FORBIDDEN`.
 */
export const listOwnComputers = async (
  caller: IdentityCaller,
  page: PageSlice<Prisma.IdentityWhereInput>,
  now: Date = new Date(),
): Promise<IdentityView[]> => {
  if (caller.scope === "workspace") {
    throw new ServiceError(
      "FORBIDDEN",
      "This key reaches one vault only and cannot list computers.",
    );
  }
  const { organizationId, userId } = caller;
  const rows = await db.identity.findMany({
    where: { AND: [page.where, { organizationId, userId, deletedAt: null }] },
    orderBy: page.orderBy,
    take: page.take,
    select: identitySelect(now),
  });
  return toViews(caller, organizationId, rows);
};

/** What an identity reads of itself: it, its organization, and its key. */
export interface OwnIdentity {
  identity: IdentityView;
  organization: { id: string; name: string; slug: string | null };
  authKey: { id: string; name: string; expiresAt: Date };
}

/**
 * An identity reads itself, its organization and the auth key that
 * called. It may change nothing: `canChange` is false. `NOT_FOUND` when
 * any of the three is gone since its key was checked.
 */
export const getOwnIdentity = async (
  principal: Pick<
    IdentityPrincipal,
    "identityId" | "organizationId" | "authKeyId"
  >,
  now: Date = new Date(),
): Promise<OwnIdentity> => {
  const { identityId, organizationId, authKeyId } = principal;
  const [row, organization, authKey] = await Promise.all([
    db.identity.findFirst({
      where: { id: identityId, organizationId, deletedAt: null },
      select: identitySelect(now),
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
  const [identity] = row ? await toViews(null, organizationId, [row]) : [];
  if (!identity || !organization || !authKey) throw identityNotFound();
  return { identity, organization, authKey };
};

// ── Writes ───────────────────────────────────────────────────────────────

/**
 * Checks the caller may make an identity on this vault: it is in their
 * organization and they manage it. `NOT_FOUND` for another organization's
 * vault, `FORBIDDEN` for one of theirs they do not manage.
 */
export const assertMayAddIdentity = async (
  caller: IdentityCaller,
  vaultId: string,
): Promise<void> => {
  await assertVaultAccess(caller, vaultId);
  await requireWorkspaceManagement(caller, vaultId);
};

export interface NewIdentityInput {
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
  /** Set for a vault's identity, so its audit row carries the vault. */
  vaultId: string | null;
}

/**
 * Makes a vault's identity. The caller has checked `assertMayAddIdentity`.
 * A live identity of the same name on the vault is a 409.
 */
export const createIdentityInTx = async (
  tx: Prisma.TransactionClient,
  input: NewIdentityInput,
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

export interface IdentityChange {
  name?: string;
  /** null or empty: no description. */
  description?: string | null;
  /** true: paused now. false: turned on again. */
  paused?: boolean;
}

/**
 * Changes a live identity's name, description or pause. The caller has
 * checked `changeableIdentity`. Its row is locked until the transaction
 * ends, so a change and a delete of one identity cannot cross. `NOT_FOUND`
 * when it was deleted meanwhile. A pause keeps its first time: pausing a
 * paused identity changes nothing. `previousName` and `wasPaused` are what
 * the locked row held, so two changes that cross each record the other.
 * A change that sets no field writes nothing and answers the locked row.
 */
export const changeIdentityInTx = async (
  tx: Prisma.TransactionClient,
  identity: { id: string; organizationId: string },
  change: IdentityChange,
  now: Date,
): Promise<
  WrittenIdentity & {
    previousName: string;
    paused: boolean;
    wasPaused: boolean;
  }
> => {
  const { id, organizationId } = identity;
  const [held] = await tx.$queryRaw<
    { name: string; vault_id: string | null; disabled_at: Date | null }[]
  >`SELECT name, vault_id, disabled_at FROM identities WHERE id = ${id} AND organization_id = ${organizationId} AND deleted_at IS NULL FOR UPDATE`;
  if (!held) throw identityNotFound();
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
    if (!row) throw identityNotFound();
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
  /** Set for a computer: its person. */
  userId: string | null;
}

/** What a delete took with it. */
export interface DeletedIdentities extends EndedSessions {
  deleted: DeletedIdentity[];
  revokedAuthKeyCount: number;
}

/**
 * Deletes every live identity of one organization that `where` selects:
 * the ONE write that deletes an identity. Its auth keys are revoked and
 * the sessions it started are ended in this transaction, each session with
 * its own audit row, so nothing an identity holds or started outlives it.
 * The row stays, marked deleted, so its sessions can still name it.
 */
const deleteIdentitiesInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  where: Prisma.IdentityWhereInput,
  now: Date,
  reason: Extract<SessionEndReason, "identity_deleted" | "member_removed">,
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
 * Deletes one identity. The caller has checked `changeableIdentity`.
 * `NOT_FOUND` when it was deleted meanwhile.
 */
export const deleteIdentityInTx = async (
  tx: Prisma.TransactionClient,
  identity: { id: string; organizationId: string },
  now: Date,
): Promise<DeletedIdentities & { identity: DeletedIdentity }> => {
  const result = await deleteIdentitiesInTx(
    tx,
    identity.organizationId,
    { id: identity.id },
    now,
    "identity_deleted",
  );
  const [gone] = result.deleted;
  if (!gone) throw identityNotFound();
  return { ...result, identity: gone };
};

/**
 * Removes a person's computers in one organization, and only computers:
 * the person left it. A deleted account comes here the same way, once for
 * each organization the person is removed from. Their auth keys are
 * revoked and their sessions ended in this transaction. The caller tells
 * the gateway after its commit.
 */
export const removeComputersInTx = async (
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
