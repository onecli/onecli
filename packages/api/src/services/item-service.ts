import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getApp } from "../apps/registry";
import { hostPatternsOf } from "../apps/app-permissions";
import { getAppPermissionDefinition } from "../apps/app-permissions";
import { isLlmProviderId } from "../llm/registry";
import { ServiceError } from "./errors";
import { getItemLinkHooks } from "../providers/hooks/item-link-hooks";
import {
  KEY_DEFAULT,
  assertLevelsAllowed,
  PERMISSION_SOURCE,
  assertPermissionWrite,
  deleteItemPermissionsInTx,
  itemPermissionsFrom,
  loadVaultPermissionRules,
  summarize,
  withVaultPolicyTx,
  writeItemPermissionsInTx,
} from "./permission-service";
import type {
  ItemPermissions,
  PermissionItem,
  PermissionSummary,
  PermissionWrite,
} from "./permission-service";
import { buildSecretCreate, updateSecret } from "./secret-service";
import { isPathInjection, isPathSafeValue } from "../validations/secret";
import {
  listVersions,
  restoreVersionInTx,
  versionConfigOf,
  writeVersionInTx,
} from "./item-version-service";
import type { VersionView } from "./item-version-service";
import { deleteConnection } from "./connection-service";
import { getConnectionHooks, getResourceHooks } from "../providers";
import { destroyDeletedItem } from "./item-retention-service";
import { assertLlmKeyWorks } from "./llm-key-check";
import type { DeletedItemRef } from "./item-retention-service";
import type { CreateSecretInput } from "../validations/secret";
import { assertVaultAccess } from "./vault-service";
import { firstFreeName, llmKeyName } from "./free-name";
import type { VaultCaller } from "./vault-service";

/**
 * Items: a view over today's `Secret` and `AppConnection` rows with one id
 * space. The `/v2` id is the row's own
 * uuid, and a lookup tries both tables inside the organization fence.
 *
 * Zero credentials: the selects below are the only columns these reads
 * ever load. They never name `encryptedValue`, `credentials`, `opRef`,
 * `injectionConfig` or `metadata`, so no value, ciphertext or reference to
 * one can reach an answer, whatever a caller does with the view.
 *
 * Only rows of a vault are items. An organization credential (`scope =
 * 'organization'`, no vault) is in no vault, so the reads for a person do
 * not show it, and its id answers `NOT_FOUND`. One read does show some:
 * `readUsableItems`, for an agent, adds the organization items the build
 * says are shared with the agent's vault.
 */

export const ITEM_KINDS = ["app", "api_key", "llm_key"] as const;
export type ItemKind = (typeof ITEM_KINDS)[number];

export const ITEM_STATES = [
  "ready",
  "reauth_required",
  "disconnected",
] as const;
export type ItemState = (typeof ITEM_STATES)[number];

export interface ItemView {
  id: string;
  vaultId: string;
  kind: ItemKind;
  name: string;
  service: string | null;
  hosts: string[];
  state: ItemState;
  permissionSummary: PermissionSummary;
  /** The gateway may send it over plain http://. Off by default. */
  allowPlainHttp: boolean;
  createdAt: Date;
  /** When its value was last set (create, a new value, a token refresh). */
  rotatedAt: Date;
  /** When the gateway last injected it, to the hour. Null: never used. */
  lastUsedAt: Date | null;
  /** Off: the gateway ignores it, whatever its permission says. */
  enabled: boolean;
  /** A key's current version (0 for an app, which has none). */
  version: number;
  /** When it was deleted. Null for a live item. */
  deletedAt: Date | null;
}

const secretSelect = {
  id: true,
  workspaceId: true,
  name: true,
  type: true,
  hostPattern: true,
  allowPlainHttp: true,
  createdAt: true,
  rotatedAt: true,
  lastUsedAt: true,
  enabled: true,
  currentVersion: true,
  deletedAt: true,
} satisfies Prisma.SecretSelect;

const connectionSelect = {
  id: true,
  workspaceId: true,
  provider: true,
  label: true,
  status: true,
  reauthRequiredAt: true,
  allowPlainHttp: true,
  connectedAt: true,
  rotatedAt: true,
  lastUsedAt: true,
  enabled: true,
  deletedAt: true,
} satisfies Prisma.AppConnectionSelect;

export type SecretItemRow = Prisma.SecretGetPayload<{
  select: typeof secretSelect;
}>;
export type ConnectionItemRow = Prisma.AppConnectionGetPayload<{
  select: typeof connectionSelect;
}>;

/** A known LLM provider's key is an `llm_key`. Every other secret type is an `api_key`. */
export const secretKind = (type: string): ItemKind =>
  isLlmProviderId(type) ? "llm_key" : "api_key";

/** An app's hosts: every host its catalog's tools answer on, sorted. */
export const appHosts = (provider: string): string[] => {
  const hosts = new Set<string>();
  for (const group of getAppPermissionDefinition(provider)?.groups ?? []) {
    for (const tool of group.tools) {
      for (const host of hostPatternsOf(tool)) hosts.add(host);
    }
  }
  return [...hosts].sort();
};

/** A connection that must sign in again, or that was turned off, is not ready. */
export const connectionState = (row: {
  status: string;
  reauthRequiredAt: Date | null;
}): ItemState => {
  if (row.reauthRequiredAt !== null) return "reauth_required";
  return row.status === "connected" ? "ready" : "disconnected";
};

export const secretItemOf = (row: SecretItemRow): PermissionItem => ({
  table: "secret",
  id: row.id,
});

export const connectionItemOf = (row: ConnectionItemRow): PermissionItem => ({
  table: "connection",
  id: row.id,
  provider: row.provider,
});

export const secretToItem = (
  row: SecretItemRow,
  vaultId: string,
  permissions: ItemPermissions,
): ItemView => ({
  id: row.id,
  vaultId,
  kind: secretKind(row.type),
  name: row.name,
  // An LLM key names its provider. A plain API key has no service of its own.
  service: isLlmProviderId(row.type) ? row.type : null,
  hosts: [row.hostPattern],
  // A secret has no sign-in to lose.
  state: "ready",
  permissionSummary: summarize(permissions),
  allowPlainHttp: row.allowPlainHttp,
  createdAt: row.createdAt,
  rotatedAt: row.rotatedAt,
  lastUsedAt: row.lastUsedAt,
  enabled: row.enabled,
  version: row.currentVersion,
  deletedAt: row.deletedAt,
});

export const connectionToItem = (
  row: ConnectionItemRow,
  vaultId: string,
  permissions: ItemPermissions,
): ItemView => ({
  id: row.id,
  vaultId,
  kind: "app",
  name: row.label ?? getApp(row.provider)?.name ?? row.provider,
  service: row.provider,
  hosts: appHosts(row.provider),
  state: connectionState(row),
  permissionSummary: summarize(permissions),
  allowPlainHttp: row.allowPlainHttp,
  // A connection's row has no createdAt: it is made when it connects.
  createdAt: row.connectedAt,
  rotatedAt: row.rotatedAt,
  lastUsedAt: row.lastUsedAt,
  enabled: row.enabled,
  version: 0,
  deletedAt: row.deletedAt,
});

/** Where a page starts, decoded from the cursor by the route. */
export interface ItemPosition {
  createdAt: Date;
  id: string;
}

const secretAfter = (p: ItemPosition): Prisma.SecretWhereInput => ({
  OR: [
    { createdAt: { lt: p.createdAt } },
    { createdAt: p.createdAt, id: { lt: p.id } },
  ],
});

const connectionAfter = (p: ItemPosition): Prisma.AppConnectionWhereInput => ({
  OR: [
    { connectedAt: { lt: p.createdAt } },
    { connectedAt: p.createdAt, id: { lt: p.id } },
  ],
});

const newestFirst = (a: ItemView, b: ItemView): number =>
  b.createdAt.getTime() - a.createdAt.getTime() ||
  (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** An item with its permissions in full, as the vault's rules give them. */
export interface ItemWithPermissions {
  view: ItemView;
  permissions: ItemPermissions;
}

/**
 * The organization items a vault may use besides its own, by table. The
 * ids come from the build's item link hook, and are never trusted alone:
 * each is read again with the organization and the organization scope.
 */
interface SharedIds {
  secretIds: string[];
  connectionIds: string[];
}

const readItems = async (
  organizationId: string,
  vaultId: string,
  page: { after: ItemPosition | null; take: number },
  shared: SharedIds | null,
): Promise<ItemWithPermissions[]> => {
  const own = {
    workspaceId: vaultId,
    scope: "workspace",
    workspace: { organizationId },
    deletedAt: null,
  };
  // A shared item is an organization's row with no vault of its own. One
  // that is turned off or deleted is not usable: the gateway loads neither.
  const sharedRow = (ids: string[]) => ({
    id: { in: ids },
    scope: "organization",
    organizationId,
    workspaceId: null,
    enabled: true,
    deletedAt: null,
  });
  const secretFence: Prisma.SecretWhereInput =
    shared && shared.secretIds.length > 0
      ? { OR: [own, sharedRow(shared.secretIds)] }
      : own;
  // A shared app is usable only while it is connected: the gateway loads
  // no other. A vault's own app is shown in every state.
  const connectionFence: Prisma.AppConnectionWhereInput =
    shared && shared.connectionIds.length > 0
      ? {
          OR: [
            own,
            { ...sharedRow(shared.connectionIds), status: "connected" },
          ],
        }
      : own;
  const [secrets, connections, rules] = await Promise.all([
    db.secret.findMany({
      where: page.after
        ? { AND: [secretFence, secretAfter(page.after)] }
        : secretFence,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: page.take,
      select: secretSelect,
    }),
    db.appConnection.findMany({
      where: page.after
        ? { AND: [connectionFence, connectionAfter(page.after)] }
        : connectionFence,
      orderBy: [{ connectedAt: "desc" }, { id: "desc" }],
      take: page.take,
      select: connectionSelect,
    }),
    loadVaultPermissionRules(organizationId, vaultId),
  ]);
  const items: ItemWithPermissions[] = [
    ...secrets.map((row) => {
      const permissions = itemPermissionsFrom(secretItemOf(row), rules);
      return { view: secretToItem(row, vaultId, permissions), permissions };
    }),
    ...connections.map((row) => {
      const permissions = itemPermissionsFrom(connectionItemOf(row), rules);
      return { view: connectionToItem(row, vaultId, permissions), permissions };
    }),
  ];
  return items.sort((a, b) => newestFirst(a.view, b.view)).slice(0, page.take);
};

/**
 * One vault's own items with their permissions, newest first, `take` at
 * most. Both tables are read from the same position and merged, so the
 * order is total across them. Fenced by the organization in each query. It
 * checks no caller: whoever calls it has already shown the vault is theirs
 * to read.
 */
export const readVaultItems = (
  organizationId: string,
  vaultId: string,
  page: { after: ItemPosition | null; take: number },
): Promise<ItemWithPermissions[]> =>
  readItems(organizationId, vaultId, page, null);

/**
 * Everything a vault's agents may use: the vault's own items, and the
 * organization items shared with it, in one list and one order. Which
 * items are shared is the build's answer (the item link hook). With no
 * answer none is, and this reads what `readVaultItems` reads. The
 * permissions are the vault's own for every item. It checks no caller.
 */
export const readUsableItems = async (
  organizationId: string,
  vaultId: string,
  page: { after: ItemPosition | null; take: number },
): Promise<ItemWithPermissions[]> => {
  const hooks = getItemLinkHooks();
  const [secretIds, connectionIds] = await Promise.all([
    hooks.linkedItemIds(db, { organizationId, vaultId, table: "secret" }),
    hooks.linkedItemIds(db, { organizationId, vaultId, table: "connection" }),
  ]);
  return readItems(organizationId, vaultId, page, {
    secretIds,
    connectionIds,
  });
};

/**
 * The names of these items, for the request log: only items still live
 * (not deleted) on one of `vaultIds` in `organizationId`, the vaults the
 * caller can use now, under the same fence as the item list. An id outside
 * that, or deleted, has no entry: the caller learns nothing about it.
 */
export const itemNamesIn = async (
  organizationId: string,
  vaultIds: readonly string[],
  itemIds: readonly string[],
): Promise<Map<string, string>> => {
  const ids = [...new Set(itemIds)];
  if (ids.length === 0 || vaultIds.length === 0) return new Map();
  const fence = {
    id: { in: ids },
    workspaceId: { in: [...vaultIds] },
    scope: "workspace",
    workspace: { organizationId },
    deletedAt: null,
  };
  const [secrets, connections] = await Promise.all([
    db.secret.findMany({ where: fence, select: { id: true, name: true } }),
    db.appConnection.findMany({
      where: fence,
      select: { id: true, provider: true, label: true },
    }),
  ]);
  return new Map([
    ...secrets.map((row): [string, string] => [row.id, row.name]),
    ...connections.map((row): [string, string] => [
      row.id,
      row.label ?? getApp(row.provider)?.name ?? row.provider,
    ]),
  ]);
};

/** One vault's items, for a person who may use the vault. */
export const listVaultItems = async (
  caller: VaultCaller,
  vaultId: string,
  page: { after: ItemPosition | null; take: number },
): Promise<ItemView[]> => {
  await assertVaultAccess(caller, vaultId);
  const items = await readVaultItems(caller.organizationId, vaultId, page);
  return items.map((item) => item.view);
};

const lastDeletedFirst = (a: ItemView, b: ItemView): number =>
  (b.deletedAt?.getTime() ?? 0) - (a.deletedAt?.getTime() ?? 0) ||
  (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** Where a page of deleted items starts: the last row's deletion, then id. */
const deletedAfter = (p: ItemPosition) => ({
  OR: [
    { deletedAt: { lt: p.createdAt } },
    { deletedAt: p.createdAt, id: { lt: p.id } },
  ],
});

/**
 * One vault's deleted items (Recently deleted), the last deleted first,
 * `take` at most. Sees deleted rows on purpose: it reads only those. The
 * page position is the deletion time, carried in the cursor's createdAt.
 */
export const listDeletedVaultItems = async (
  caller: VaultCaller,
  vaultId: string,
  page: { after: ItemPosition | null; take: number },
): Promise<ItemView[]> => {
  await assertVaultAccess(caller, vaultId);
  const fence = {
    workspaceId: vaultId,
    scope: "workspace",
    workspace: { organizationId: caller.organizationId },
    deletedAt: { not: null },
  };
  const where = page.after ? { AND: [fence, deletedAfter(page.after)] } : fence;
  const [secrets, connections, rules] = await Promise.all([
    db.secret.findMany({
      where,
      orderBy: [{ deletedAt: "desc" }, { id: "desc" }],
      take: page.take,
      select: secretSelect,
    }),
    db.appConnection.findMany({
      where,
      orderBy: [{ deletedAt: "desc" }, { id: "desc" }],
      take: page.take,
      select: connectionSelect,
    }),
    loadVaultPermissionRules(caller.organizationId, vaultId),
  ]);
  const items = [
    ...secrets.map((row) =>
      secretToItem(row, vaultId, itemPermissionsFrom(secretItemOf(row), rules)),
    ),
    ...connections.map((row) =>
      connectionToItem(
        row,
        vaultId,
        itemPermissionsFrom(connectionItemOf(row), rules),
      ),
    ),
  ];
  return items.sort(lastDeletedFirst).slice(0, page.take);
};

const itemNotFound = () => new ServiceError("NOT_FOUND", "Item not found.");

type FoundItem =
  | { table: "secret"; row: SecretItemRow; vaultId: string }
  | { table: "connection"; row: ConnectionItemRow; vaultId: string };

/**
 * Finds an item by id in either table, inside the caller's organization,
 * and checks they may use its vault. `NOT_FOUND` outside the organization
 * or outside every vault, `FORBIDDEN` for a vault they cannot use.
 */
const findItem = async (
  caller: VaultCaller,
  itemId: string,
): Promise<FoundItem> => {
  const fence = {
    id: itemId,
    scope: "workspace",
    workspace: { organizationId: caller.organizationId },
    deletedAt: null,
  };
  const [secret, connection] = await Promise.all([
    db.secret.findFirst({ where: fence, select: secretSelect }),
    db.appConnection.findFirst({ where: fence, select: connectionSelect }),
  ]);
  let found: FoundItem | null = null;
  if (secret?.workspaceId) {
    found = { table: "secret", row: secret, vaultId: secret.workspaceId };
  } else if (connection?.workspaceId) {
    found = {
      table: "connection",
      row: connection,
      vaultId: connection.workspaceId,
    };
  }
  if (!found) throw itemNotFound();
  await assertVaultAccess(caller, found.vaultId);
  return found;
};

const permissionsOf = async (
  caller: VaultCaller,
  found: FoundItem,
): Promise<ItemPermissions> => {
  const rules = await loadVaultPermissionRules(
    caller.organizationId,
    found.vaultId,
  );
  return itemPermissionsFrom(
    found.table === "secret"
      ? secretItemOf(found.row)
      : connectionItemOf(found.row),
    rules,
  );
};

export const getItem = async (
  caller: VaultCaller,
  itemId: string,
): Promise<ItemView> => {
  const found = await findItem(caller, itemId);
  const permissions = await permissionsOf(caller, found);
  return found.table === "secret"
    ? secretToItem(found.row, found.vaultId, permissions)
    : connectionToItem(found.row, found.vaultId, permissions);
};

export const getItemPermissions = async (
  caller: VaultCaller,
  itemId: string,
): Promise<ItemPermissions> =>
  permissionsOf(caller, await findItem(caller, itemId));

// ── Writes ───────────────────────────────────────────────────────────────────
//
// Keys only: an app is connected through its sign-in flow,
// never by a value posted here. Every write that changes what the gateway
// does runs under the vault's policy lock and republishes it
// (`withVaultPolicyTx`). The caller flushes the gateway (`withAudit`).

/** The keys `/v2` can make: an API key, or an LLM provider's key. */
export type KeyItemInput =
  | {
      kind: "api_key";
      name: string;
      value: string;
      hostPattern: string;
      pathPattern?: string;
      injectionConfig?: CreateSecretInput["injectionConfig"];
    }
  | {
      kind: "llm_key";
      /** Left out, the API names it (`keyNameToPick`). */
      name?: string;
      value: string;
      provider: "anthropic" | "openai";
    };

/**
 * The name to start from when the API names a key itself: an LLM key sent
 * without a name goes by its kind (`llmKeyName`: "Anthropic API key", then
 * "Anthropic API key 2"...; "Claude account" for a sign-in). Null: the
 * caller named it, and that name is the one checked.
 */
export const keyNameToPick = (input: KeyItemInput): string | null =>
  input.kind === "llm_key" && input.name === undefined
    ? llmKeyName(input.provider, input.value)
    : null;

const LLM_HOSTS = {
  anthropic: "api.anthropic.com",
  openai: "api.openai.com",
} as const;

/** The stored form of a `/v2` key: the same for a vault's key and a shared key. */
export const toSecretInput = (input: KeyItemInput): CreateSecretInput =>
  input.kind === "api_key"
    ? {
        name: input.name,
        type: "generic",
        valueSource: "inline",
        value: input.value,
        hostPattern: input.hostPattern,
        pathPattern: input.pathPattern,
        injectionConfig: input.injectionConfig,
      }
    : {
        name: input.name ?? llmKeyName(input.provider, input.value),
        type: input.provider,
        valueSource: "inline",
        value: input.value,
        hostPattern: LLM_HOSTS[input.provider],
        injectionConfig: null,
      };

/** Another item of this name in the vault (a key's name, an app's label). */
const assertNameFree = async (
  tx: Prisma.TransactionClient,
  vaultId: string,
  name: string,
  except: string,
): Promise<void> => {
  // A deleted item holds no name.
  const fence = { workspaceId: vaultId, scope: "workspace", deletedAt: null };
  const [secret, connection] = await Promise.all([
    tx.secret.findFirst({
      where: { ...fence, name, NOT: { id: except } },
      select: { id: true },
    }),
    tx.appConnection.findFirst({
      where: { ...fence, label: name, NOT: { id: except } },
      select: { id: true },
    }),
  ]);
  if (secret || connection) {
    throw new ServiceError(
      "CONFLICT",
      "The vault already holds an item with this name.",
    );
  }
};

/** The names in the vault that start with `base`, for `firstFreeName`. */
const vaultNamesFrom = async (
  tx: Prisma.TransactionClient,
  vaultId: string,
  base: string,
): Promise<Set<string>> => {
  const fence = { workspaceId: vaultId, scope: "workspace", deletedAt: null };
  const [secrets, connections] = await Promise.all([
    tx.secret.findMany({
      where: { ...fence, name: { startsWith: base } },
      select: { name: true },
    }),
    tx.appConnection.findMany({
      where: { ...fence, label: { startsWith: base } },
      select: { label: true },
    }),
  ]);
  return new Set([
    ...secrets.map((secret) => secret.name),
    ...connections.flatMap((connection) =>
      connection.label === null ? [] : [connection.label],
    ),
  ]);
};

/**
 * What a sign-in adds to a new key's row, next to what the value gives
 * it: its OAuth metadata and the sealed refresh token. Computed from the
 * row's id (known before the insert, so a cell can be sealed for it) and
 * written on the same insert.
 */
export type KeyItemExtras = (
  secretId: string,
) => Promise<
  Pick<Prisma.SecretUncheckedCreateInput, "metadata" | "refreshCiphertext">
>;

/**
 * Writes a built key into a vault with its default permission (always
 * allow) and its first version. The caller holds the vault's policy lock
 * (`withVaultPolicyTx`) and has checked the vault. Returns the item's id.
 * With `pickName`, the key's name is where the API starts (`keyNameToPick`)
 * and the first free one is taken; without, its name must be free.
 */
export const insertKeyItemInTx = async (
  tx: Prisma.TransactionClient,
  vault: { organizationId: string; vaultId: string },
  key: Awaited<ReturnType<typeof buildSecretCreate>>,
  userId: string,
  { pickName = false }: { pickName?: boolean } = {},
): Promise<string> => {
  const { organizationId, vaultId } = vault;
  const asked = String(key.data.name);
  const name = pickName
    ? firstFreeName(asked, await vaultNamesFrom(tx, vaultId, asked))
    : asked;
  if (!pickName) await assertNameFree(tx, vaultId, name, "");
  const row = await tx.secret.create({
    data: { ...key.data, name },
    select: { id: true },
  });
  await writeItemPermissionsInTx(
    tx,
    organizationId,
    vaultId,
    { table: "secret", id: row.id },
    KEY_DEFAULT,
    userId,
  );
  await writeVersionInTx(
    tx,
    // Made in this transaction: nobody can have moved it yet.
    { secretId: row.id, organizationId, fence: null },
    key.plaintext,
    versionConfigOf(key.data),
    userId,
  );
  return row.id;
};

/**
 * Makes a key in a vault the caller can use, and its default permission
 * (always allow), in one transaction. The answer is the item,
 * never the value.
 */
export const createKeyItem = async (
  caller: VaultCaller,
  vaultId: string,
  input: KeyItemInput,
  extras?: KeyItemExtras,
): Promise<ItemView> => {
  await assertVaultAccess(caller, vaultId);
  // Checked and encrypted before the transaction, by the same code `/v1`
  // uses. Nothing is written until the transaction.
  const built = await buildSecretCreate(
    { workspaceId: vaultId },
    toSecretInput(input),
  );
  // A pasted LLM key is asked of its provider before it is kept; a
  // sign-in's token (`extras`) came from the provider just now.
  if (input.kind === "llm_key" && !extras) {
    await assertLlmKeyWorks(input.provider, input.value.trim());
  }
  const key = extras
    ? {
        ...built,
        data: { ...built.data, ...(await extras(String(built.data.id))) },
      }
    : built;
  const id = await withVaultPolicyTx(vaultId, caller.userId, (tx) =>
    insertKeyItemInTx(
      tx,
      { organizationId: caller.organizationId, vaultId },
      key,
      caller.userId,
      { pickName: keyNameToPick(input) !== null },
    ),
  );
  return getItem(caller, id);
};

/** Renames an item: a key's name, an app's label. */
export const renameItem = async (
  caller: VaultCaller,
  itemId: string,
  name: string,
): Promise<ItemView> => {
  const found = await findItem(caller, itemId);
  await db.$transaction(async (tx) => {
    await assertNameFree(tx, found.vaultId, name, itemId);
    // Fenced in the write too: the row must still be in the vault the
    // caller was checked against.
    const where = {
      id: itemId,
      workspaceId: found.vaultId,
      scope: "workspace",
    };
    const { count } =
      found.table === "secret"
        ? await tx.secret.updateMany({ where, data: { name } })
        : await tx.appConnection.updateMany({ where, data: { label: name } });
    if (count === 0) throw itemNotFound();
  });
  return getItem(caller, itemId);
};

/**
 * Turns the plain http setting on or off for a vault item: the
 * gateway then may, or may not, send it over http://. Anyone who may use
 * the vault may change it, as on `/v1` for a workspace's own row. Only
 * vault items are reached here (the find is fenced on `scope: "workspace"`).
 */
export const setItemPlainHttp = async (
  caller: VaultCaller,
  itemId: string,
  allowPlainHttp: boolean,
): Promise<ItemView> => {
  // A vault the caller cannot use reads as no such item: the answer never
  // says that an item exists (403 would).
  const found = await findItem(caller, itemId).catch((error: unknown) => {
    if (error instanceof ServiceError && error.code === "FORBIDDEN")
      throw itemNotFound();
    throw error;
  });
  // Fenced in the write too: the row must still be in the vault the
  // caller was checked against.
  const where = { id: itemId, workspaceId: found.vaultId, scope: "workspace" };
  const { count } =
    found.table === "secret"
      ? await db.secret.updateMany({ where, data: { allowPlainHttp } })
      : await db.appConnection.updateMany({ where, data: { allowPlainHttp } });
  if (count === 0) throw itemNotFound();
  return getItem(caller, itemId);
};

/**
 * Turns an item on or off for agents. Off is a pause, not a permission:
 * the gateway ignores the item whatever its permission says, and requests
 * to its hosts go out with no credential. Anyone who may use the vault may
 * change it. A vault the caller cannot use reads as no such item.
 */
export const setItemEnabled = async (
  caller: VaultCaller,
  itemId: string,
  enabled: boolean,
): Promise<ItemView> => {
  const found = await findItem(caller, itemId).catch((error: unknown) => {
    if (error instanceof ServiceError && error.code === "FORBIDDEN")
      throw itemNotFound();
    throw error;
  });
  // Fenced in the write too: the row must still be in the vault the
  // caller was checked against, in the caller's organization.
  const where = {
    id: itemId,
    workspaceId: found.vaultId,
    scope: "workspace",
    workspace: { organizationId: caller.organizationId },
  };
  const { count } =
    found.table === "secret"
      ? await db.secret.updateMany({ where, data: { enabled } })
      : await db.appConnection.updateMany({ where, data: { enabled } });
  if (count === 0) throw itemNotFound();
  return getItem(caller, itemId);
};

/**
 * Moves a key to another vault the caller can use: in one
 * transaction under both vaults' locks, its permission rules on the old
 * vault go, the row moves, and the defaults are written on the new vault.
 * Both vaults republish. The caller flushes both from the gateway.
 */
export const moveItem = async (
  caller: VaultCaller,
  itemId: string,
  toVaultId: string,
): Promise<{ item: ItemView; fromVaultId: string }> => {
  const found = await findItem(caller, itemId);
  if (found.table === "connection") {
    // A connection carries a sign-in, copies and app settings tied to its
    // vault, so it cannot be moved.
    throw new ServiceError(
      "UNPROCESSABLE",
      "Apps cannot be moved. Connect the app again in the other vault.",
    );
  }
  // The target is checked like any vault: 404 outside the organization,
  // 403 when the caller cannot use it.
  await assertVaultAccess(caller, toVaultId);
  const fromVaultId = found.vaultId;
  if (toVaultId === fromVaultId) {
    return { item: await getItem(caller, itemId), fromVaultId };
  }
  const item: PermissionItem = { table: "secret", id: itemId };
  await withVaultPolicyTx(
    toVaultId,
    caller.userId,
    async (tx) => {
      await assertNameFree(tx, toVaultId, found.row.name, itemId);
      // A custom or grant rule that names the key would follow it to a
      // vault it does not belong to. Removing just its target would widen
      // it (a rule with no target matches everything), so refuse instead.
      const other = await tx.policyRuleV2.findFirst({
        where: {
          status: "draft",
          NOT: { source: PERMISSION_SOURCE, workspaceId: fromVaultId },
          // Fenced like every query, though the key is already fenced.
          OR: [
            { workspace: { organizationId: caller.organizationId } },
            { organizationId: caller.organizationId },
          ],
          targets: { some: { secretId: itemId } },
        },
        select: { id: true },
      });
      if (other) {
        throw new ServiceError(
          "CONFLICT",
          "A policy rule names this key. Remove it from the rule first.",
        );
      }
      await deleteItemPermissionsInTx(tx, fromVaultId, item);
      const { count } = await tx.secret.updateMany({
        where: { id: itemId, workspaceId: fromVaultId, scope: "workspace" },
        data: { workspaceId: toVaultId },
      });
      if (count === 0) throw itemNotFound();
      await writeItemPermissionsInTx(
        tx,
        caller.organizationId,
        toVaultId,
        item,
        KEY_DEFAULT,
        caller.userId,
      );
    },
    [fromVaultId],
  );
  return { item: await getItem(caller, itemId), fromVaultId };
};

/**
 * Deletes an item softly: it leaves every read at once (the gateway, lists,
 * counts, grants) and stays restorable until the daily job destroys it.
 * Its permission rules stay: a rule naming a deleted item resolves to
 * nothing, and a restore brings the item back with the access it had. A
 * key is marked in its vault's policy transaction. An app goes through the
 * connection delete (its copies get their own key first).
 */
export const deleteItem = async (
  caller: VaultCaller,
  itemId: string,
): Promise<{ id: string; name: string; vaultId: string; kind: ItemKind }> => {
  const found = await findItem(caller, itemId);
  const vaultId = found.vaultId;
  if (found.table === "secret") {
    await withVaultPolicyTx(vaultId, caller.userId, async (tx) => {
      const { count } = await tx.secret.updateMany({
        where: {
          id: itemId,
          workspaceId: vaultId,
          scope: "workspace",
          deletedAt: null,
        },
        data: { deletedAt: new Date() },
      });
      if (count === 0) throw itemNotFound();
    });
    return {
      id: itemId,
      name: found.row.name,
      vaultId,
      kind: secretKind(found.row.type),
    };
  }
  await deleteConnection({ workspaceId: vaultId }, itemId);
  return {
    id: itemId,
    name: found.row.label ?? found.row.provider,
    vaultId,
    kind: "app",
  };
};

/**
 * A deleted item, by id, inside the caller's organization, in a vault they
 * may use. Sees deleted rows on purpose: only a restore reads it.
 */
const findDeletedItem = async (
  caller: VaultCaller,
  itemId: string,
): Promise<FoundItem> => {
  const fence = {
    id: itemId,
    scope: "workspace",
    workspace: { organizationId: caller.organizationId },
    deletedAt: { not: null },
  };
  const [secret, connection] = await Promise.all([
    db.secret.findFirst({ where: fence, select: secretSelect }),
    db.appConnection.findFirst({ where: fence, select: connectionSelect }),
  ]);
  let found: FoundItem | null = null;
  if (secret?.workspaceId) {
    found = { table: "secret", row: secret, vaultId: secret.workspaceId };
  } else if (connection?.workspaceId) {
    found = {
      table: "connection",
      row: connection,
      vaultId: connection.workspaceId,
    };
  }
  if (!found) throw itemNotFound();
  await assertVaultAccess(caller, found.vaultId);
  return found;
};

/**
 * Destroys a deleted item for good, with its versions and permission
 * rules, audited DESTROY with its id and name by the caller. The caller
 * must be able to use its vault. A live item answers 409: delete it first,
 * so a destroy never skips "Recently deleted".
 */
export const destroyItem = async (
  caller: VaultCaller & { userEmail: string },
  itemId: string,
): Promise<DeletedItemRef> => {
  let found: FoundItem;
  try {
    found = await findDeletedItem(caller, itemId);
  } catch (e) {
    if (e instanceof ServiceError && e.code === "NOT_FOUND") {
      // A live item of this organization: say so, never for another's.
      await findItem(caller, itemId);
      throw new ServiceError(
        "CONFLICT",
        "Delete this item first. It can then be destroyed from Recently deleted.",
      );
    }
    throw e;
  }
  const ref: DeletedItemRef = {
    table: found.table,
    id: itemId,
    vaultId: found.vaultId,
    organizationId: caller.organizationId,
    name:
      found.table === "secret"
        ? found.row.name
        : (found.row.label ?? found.row.provider),
  };
  const done = await destroyDeletedItem(ref, {
    kind: "user",
    userId: caller.userId,
    userEmail: caller.userEmail,
  });
  // Gone between the read and the write: another destroy got there first.
  if (!done) throw itemNotFound();
  return ref;
};

/**
 * Brings a deleted item back, with the permissions it had (they were never
 * removed). Refused with 409 when a live item of its vault took its name
 * since, and by the plan's quota like a create. Answers the item.
 */
export const restoreItem = async (
  caller: VaultCaller,
  itemId: string,
): Promise<ItemView> => {
  const found = await findDeletedItem(caller, itemId);
  const vaultId = found.vaultId;
  // A restore goes through the create hooks, so any later limit applies to
  // it too.
  if (found.table === "secret") {
    await getResourceHooks().beforeCreateSecret(caller.organizationId);
  } else {
    await getConnectionHooks().beforeCreate(caller.organizationId);
  }
  await withVaultPolicyTx(vaultId, caller.userId, async (tx) => {
    const name =
      found.table === "secret"
        ? found.row.name
        : (found.row.label ?? found.row.provider);
    await assertNameFree(tx, vaultId, name, itemId).catch((e: unknown) => {
      if (e instanceof ServiceError && e.code === "CONFLICT") {
        throw new ServiceError(
          "CONFLICT",
          `This vault already holds an item named "${name}". Rename it, then restore.`,
        );
      }
      throw e;
    });
    const where = {
      id: itemId,
      workspaceId: vaultId,
      scope: "workspace",
      deletedAt: { not: null },
    };
    const { count } =
      found.table === "secret"
        ? await tx.secret.updateMany({ where, data: { deletedAt: null } })
        : await tx.appConnection.updateMany({
            where,
            data: { deletedAt: null },
          });
    if (count === 0) throw itemNotFound();
  });
  return getItem(caller, itemId);
};

/**
 * Replaces an item's permissions on its vault: every permission rule that
 * targets it goes, and the new ones are written, then the vault
 * republishes. `item: null` with no tools leaves none.
 */
export const putItemPermissions = async (
  caller: VaultCaller,
  itemId: string,
  write: PermissionWrite,
): Promise<{ permissions: ItemPermissions; vaultId: string }> => {
  const found = await findItem(caller, itemId);
  const item =
    found.table === "secret"
      ? secretItemOf(found.row)
      : connectionItemOf(found.row);
  assertPermissionWrite(item, write);
  await assertLevelsAllowed(found.vaultId, write);
  await withVaultPolicyTx(found.vaultId, caller.userId, async (tx) => {
    await deleteItemPermissionsInTx(tx, found.vaultId, item);
    await writeItemPermissionsInTx(
      tx,
      caller.organizationId,
      found.vaultId,
      item,
      write,
      caller.userId,
    );
  });
  return {
    permissions: await getItemPermissions(caller, itemId),
    vaultId: found.vaultId,
  };
};

/** A key the caller may edit, for its versions. An app has none (422). */
const findKey = async (caller: VaultCaller, itemId: string) => {
  const found = await findItem(caller, itemId).catch((error: unknown) => {
    if (error instanceof ServiceError && error.code === "FORBIDDEN")
      throw itemNotFound();
    throw error;
  });
  if (found.table !== "secret") {
    throw new ServiceError(
      "UNPROCESSABLE",
      "An app has no versions: its sign-in is renewed, not edited.",
    );
  }
  return found;
};

/** A key's versions, newest first. Never a value. */
export const listItemVersions = async (
  caller: VaultCaller,
  itemId: string,
): Promise<VersionView[]> => {
  await findKey(caller, itemId);
  return listVersions(caller.organizationId, itemId);
};

/**
 * Puts a key's version `n` back as a new version. The same rights as an
 * edit: anyone who may use the vault. A 1Password version restores its
 * reference, never a value read from 1Password.
 */
export const restoreItemVersion = async (
  caller: VaultCaller,
  itemId: string,
  n: number,
): Promise<{
  item: ItemView;
  fromVersion: number;
  version: number;
  restoredCreatedAt: Date;
}> => {
  const found = await findKey(caller, itemId);
  const restored = await db.$transaction((tx) =>
    restoreVersionInTx(
      tx,
      {
        secretId: itemId,
        organizationId: caller.organizationId,
        scope: { workspaceId: found.vaultId },
      },
      n,
      caller.userId,
    ),
  );
  return {
    item: await getItem(caller, itemId),
    fromVersion: n,
    version: restored.version,
    restoredCreatedAt: restored.restoredCreatedAt,
  };
};

/**
 * Sets a key's value: a new version, sealed for the key's own row and for
 * the version row, and `rotatedAt` now. The same rights as an edit: anyone
 * who may use the vault. `expected` is the version the caller read; a newer
 * one answers 409 and nothing is written. Never logs or returns the value.
 */
export const replaceItemValue = async (
  caller: VaultCaller,
  itemId: string,
  value: string,
  expected: number,
): Promise<{ vaultId: string; fromVersion: number; version: number }> => {
  // Fences the organization, vault-scoped keys only, and the caller's
  // vault: everything after this runs only for a key they may use.
  const found = await findKey(caller, itemId);
  const owner = await db.secret.findFirst({
    where: { id: itemId, workspaceId: found.vaultId, deletedAt: null },
    select: { valueSource: true, injectionConfig: true, workspaceId: true },
  });
  if (!owner?.workspaceId) throw itemNotFound();
  if (owner.valueSource === "onepassword") {
    throw new ServiceError(
      "UNPROCESSABLE",
      "This key reads its value from 1Password. Change it there.",
    );
  }
  if (owner.valueSource === "keepersecurity") {
    throw new ServiceError(
      "UNPROCESSABLE",
      "This key reads its value from Keeper. Change it there.",
    );
  }
  // updateSecret checks a path value only beside a new injection config.
  // Fixed words: the value is never quoted back.
  if (
    isPathInjection(owner.injectionConfig) &&
    !isPathSafeValue(value.trim())
  ) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "This key is sent in the URL path, so its value cannot hold / ? # % spaces or control characters.",
    );
  }
  try {
    await updateSecret(
      // The key's own owner, from its row, never a vault id from the URL.
      { workspaceId: owner.workspaceId },
      itemId,
      { value },
      { userId: caller.userId, ifVersion: expected },
    );
  } catch (error) {
    if (error instanceof ServiceError && error.code === "BAD_REQUEST") {
      throw new ServiceError("UNPROCESSABLE", "Enter a value.");
    }
    if (error instanceof ServiceError && error.code === "NOT_FOUND") {
      throw itemNotFound();
    }
    throw error;
  }
  return {
    vaultId: found.vaultId,
    fromVersion: expected,
    version: expected + 1,
  };
};

/**
 * Check and set: the caller read the item at version `expected`. A key
 * that has a newer one answers 409. An app has no versions, so any value
 * but 0 is stale for it.
 */
export const assertItemVersion = async (
  caller: VaultCaller,
  itemId: string,
  expected: number,
): Promise<void> => {
  const found = await findItem(caller, itemId).catch((error: unknown) => {
    if (error instanceof ServiceError && error.code === "FORBIDDEN")
      throw itemNotFound();
    throw error;
  });
  const current =
    found.table === "secret"
      ? ((
          await db.secret.findFirst({
            where: { deletedAt: null, id: itemId, workspaceId: found.vaultId },
            select: { currentVersion: true },
          })
        )?.currentVersion ?? 0)
      : 0;
  if (current !== expected) {
    throw new ServiceError(
      "CONFLICT",
      `The item changed since you read it (now version ${current}). Read it again.`,
    );
  }
};
