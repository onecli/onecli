import type { z } from "zod";
import type {
  createItemBodySchema,
  itemDetailsSchema,
  itemSchema,
  permissionsSchema,
} from "@onecli/api/lib/openapi/items";
import {
  v2Delete,
  v2Get,
  v2Page,
  v2Patch,
  v2Post,
  v2Put,
  type V2Page,
} from "./v2-client";

/**
 * `/v2/vaults/{id}/items`, `/v2/items/{id}` and its permissions, for the
 * 3.0 screens. An item is an app or a key in a vault. No answer here has a
 * field for a key's value: the API never sends one back.
 */
export type Item = z.infer<typeof itemSchema>;
/**
 * One item as `GET /v2/items/{id}` answers: an `Item`, plus how a key is
 * sent and who added it. A write's answer is a plain `Item`, put in the
 * same cache entry until the read comes back, so both extras may be
 * missing for a moment.
 */
export type ItemDetails = Item &
  Partial<Pick<z.infer<typeof itemDetailsSchema>, "sentAs" | "addedBy">>;
type PermissionsWire = z.infer<typeof permissionsSchema>;

/**
 * What `GET /v2/items/{id}/permissions` answers. Each tool may come with a
 * human `name` and a `description` (newer API); a screen falls back to the
 * tool's id without them.
 */
export type ItemPermissions = Omit<PermissionsWire, "tools"> & {
  tools: (Omit<PermissionsWire["tools"][number], "name" | "description"> & {
    name?: string;
    description?: string;
  })[];
};

/** allow: always allowed. ask: needs approval. never: refused. */
export type PermissionLevel = NonNullable<ItemPermissions["item"]>;

/** What `PUT /v2/items/{id}/permissions` takes: the item's own level, and
 *  a level for each tool that differs from it. */
export interface PermissionsWrite {
  item: PermissionLevel | null;
  tools: { tool: string; level: PermissionLevel }[];
}

/**
 * A key to add: what `POST /v2/vaults/{id}/items` takes for an API key or
 * an LLM key. An app is not made by this call (the API answers 422): it is
 * connected in its own flow.
 */
export type NewKey = Exclude<
  z.input<typeof createItemBodySchema>,
  { kind: "app" }
>;

/** The page size the list asks for: the API's own default. */
export const ITEMS_PAGE_SIZE = 50;

const itemUrl = (id: string) => `/items/${encodeURIComponent(id)}`;

/** One page of a vault's items, newest first. */
export const list = (
  vaultId: string,
  cursor: string | null = null,
): Promise<V2Page<Item>> =>
  v2Page<Item>(`/vaults/${encodeURIComponent(vaultId)}/items`, {
    cursor: cursor || undefined,
    limit: String(ITEMS_PAGE_SIZE),
  });

export const get = (id: string): Promise<ItemDetails> =>
  v2Get<ItemDetails>(itemUrl(id));

/**
 * Adds a key to a vault. The body holds the key's value: it goes to the
 * API once and no answer brings it back. `idempotencyKey` makes a repeated
 * call (a double click, a retry after a dropped answer) add one key.
 */
export const create = (
  vaultId: string,
  key: NewKey,
  idempotencyKey: string,
): Promise<Item> =>
  v2Post<Item>(`/vaults/${encodeURIComponent(vaultId)}/items`, key, {
    idempotencyKey,
  });

/** Moves a key to another vault the person can use. Its permissions start
 *  over with the default there. An app cannot be moved (422). */
export const move = (id: string, vaultId: string): Promise<Item> =>
  v2Patch<Item>(itemUrl(id), { vaultId });

/** Gives an item a new name: a key's name, an app's label. Nothing else
 *  about it changes. A name another item in the vault has answers 409. */
export const renameItem = (id: string, name: string): Promise<Item> =>
  v2Patch<Item>(itemUrl(id), { name });

/** Lets the gateway send this item over plain http://, or stops it. One
 *  field per call: the API takes exactly one change. */
export const setPlainHttp = (
  id: string,
  allowPlainHttp: boolean,
): Promise<Item> => v2Patch<Item>(itemUrl(id), { allowPlainHttp });

export const remove = (id: string): Promise<void> => v2Delete(itemUrl(id));

/** One page of a vault's deleted items (Recently deleted), the last
 *  deleted first. Each carries `deletedAt` and `purgeAt`. */
export const listDeleted = (
  vaultId: string,
  cursor: string | null = null,
): Promise<V2Page<Item>> =>
  v2Page<Item>(`/vaults/${encodeURIComponent(vaultId)}/items`, {
    deleted: "true",
    cursor: cursor || undefined,
    limit: String(ITEMS_PAGE_SIZE),
  });

/** Brings a deleted item back, with the permissions it had. */
export const restore = (id: string): Promise<Item> =>
  v2Post<Item>(`${itemUrl(id)}/restore`);

/** Destroys a deleted item for good. A live item answers 409. */
export const destroy = (id: string): Promise<void> =>
  v2Delete(`${itemUrl(id)}?destroy=true`);

export const permissions = (id: string): Promise<ItemPermissions> =>
  v2Get<ItemPermissions>(`${itemUrl(id)}/permissions`);

/**
 * Sets a key's value, as a new version. `version` is the one the person
 * read: a newer one answers 409 and nothing changes. The body holds the
 * value: it goes to the API once and the answer never brings it back.
 */
export const replaceValue = (
  id: string,
  value: string,
  version: number,
): Promise<ItemDetails> =>
  v2Put<ItemDetails>(
    `${itemUrl(id)}/value`,
    { value },
    { headers: { "If-Match": `"${String(version)}"` } },
  );

export const putPermissions = (
  id: string,
  write: PermissionsWrite,
): Promise<ItemPermissions> =>
  v2Put<ItemPermissions>(`${itemUrl(id)}/permissions`, write);
