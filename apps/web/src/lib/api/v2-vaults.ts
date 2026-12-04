import type { z } from "zod";
import type {
  vaultMemberSchema,
  vaultSchema,
} from "@onecli/api/lib/openapi/vaults";
import type { VaultLogo } from "@onecli/api/lib/openapi/vault-logo";
import { apiUpload } from "@/lib/api-fetch";
import {
  v2Delete,
  v2Get,
  v2Page,
  v2Patch,
  v2Post,
  v2Refusal,
  type V2Page,
} from "./v2-client";

/**
 * `/v2/vaults` for the 3.0 screens. `vaults.ts` beside this file is the old
 * `/v1/vaults` (password-manager connections), an unrelated list.
 *
 * `personal` is true on the person's own personal vault only: nobody is
 * shown another person's. It is also what draws the vault's tile apart
 * (`VaultTile`).
 */
export type Vault = z.infer<typeof vaultSchema>;

/** One person with access to a vault, as the list shows them. */
export type VaultMember = z.infer<typeof vaultMemberSchema>;

/** The page size the list asks for: the API's own default. */
export const VAULTS_PAGE_SIZE = 50;

export interface VaultListQuery {
  /** Only vaults whose name contains this. Empty: the whole list. */
  q?: string;
  /** The previous page's `nextCursor`. */
  cursor?: string | null;
}

export const list = (
  { q, cursor }: VaultListQuery = {},
  /** The organization to read, where the URL names none (`/account`). */
  orgId?: string,
): Promise<V2Page<Vault>> =>
  v2Page<Vault>(
    "/vaults",
    {
      q: q || undefined,
      cursor: cursor || undefined,
      limit: String(VAULTS_PAGE_SIZE),
    },
    orgId ? { headers: { "X-Organization-Id": orgId } } : undefined,
  );

/**
 * The person's own personal vault, as a page of at most one row: none
 * where they have no personal vault in the organization. A page, so a
 * vault's page can paint its header from it (`rowFromCachedLists`).
 */
export const personal = (
  /** The organization to read, where the URL names none (`/account`). */
  orgId?: string,
): Promise<V2Page<Vault>> =>
  v2Page<Vault>(
    "/vaults",
    { personal: "true", limit: "1" },
    orgId ? { headers: { "X-Organization-Id": orgId } } : undefined,
  );

/** How many vaults a vault picker shows: search finds the rest. */
const VAULT_PICKER_SIZE = 20;

/** The first vaults whose name contains `q`, for a vault picker. */
export const pick = (q: string): Promise<V2Page<Vault>> =>
  v2Page<Vault>("/vaults", {
    q: q || undefined,
    limit: String(VAULT_PICKER_SIZE),
  });

export const get = (id: string): Promise<Vault> =>
  v2Get<Vault>(`/vaults/${encodeURIComponent(id)}`);

/**
 * Makes a vault. `idempotencyKey` makes a repeated call (a double click, a
 * retry after a dropped answer) make one vault, not two.
 */
export const create = (name: string, idempotencyKey: string): Promise<Vault> =>
  v2Post<Vault>("/vaults", { name }, { idempotencyKey });

export const rename = (id: string, name: string): Promise<Vault> =>
  v2Patch<Vault>(`/vaults/${encodeURIComponent(id)}`, { name });

export const remove = (id: string): Promise<void> =>
  v2Delete(`/vaults/${encodeURIComponent(id)}`);

/**
 * `PUT /v2/vaults/{id}/logo`: the image itself as the body (the repo sends
 * no multipart). The API tells the format by its bytes; the Content-Type
 * sent here is the file's own and only advisory.
 */
export const setLogo = async (id: string, file: Blob): Promise<VaultLogo> => {
  const res = await apiUpload(
    `/v2/vaults/${encodeURIComponent(id)}/logo`,
    file,
    { contentType: file.type },
  );
  if (!res.ok) throw await v2Refusal(res);
  return res.json();
};

/** `DELETE /v2/vaults/{id}/logo`: back to the lock or initials. */
export const removeLogo = (id: string): Promise<void> =>
  v2Delete(`/vaults/${encodeURIComponent(id)}/logo`);
