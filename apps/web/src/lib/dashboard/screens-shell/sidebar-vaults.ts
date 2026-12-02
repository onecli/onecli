import type { Vault } from "@/lib/api/v2-vaults";

/**
 * How many vaults the sidebar lists under Vaults. The rest are one click
 * away: the list ends with "All vaults", the Vaults page with its search.
 * Enough for the vaults a person works in, few enough that the rows under
 * the list (Usage, Organization) stay in view on most laptop screens.
 */
export const SIDEBAR_VAULTS_LIMIT = 8;

export interface SidebarVaultsInput {
  /** The first page of the vault list, in the API's order (oldest first). */
  page: readonly Vault[];
  /** Whether the list has more pages after `page`. */
  morePages: boolean;
  /** The person's personal vault, read on its own where `page` does not
   *  hold it. null or absent: none beyond `page`. */
  personal?: Vault | null;
  /** The vault open on the page, when the sidebar knows it. */
  current?: Vault;
  limit?: number;
}

export interface SidebarVaults {
  /** The rows to draw, in order. */
  rows: Vault[];
  /** Whether some vaults are not among `rows`: the list then ends with
   *  "All vaults". */
  more: boolean;
}

/**
 * The vaults the sidebar draws under Vaults, in a steady order: the
 * person's personal vault first, then the list's own order, at most
 * `limit` of them. The vault open on the page is always there: past the
 * limit it is drawn after the others, so the sidebar always marks where the
 * person is and the first rows never move.
 */
export const sidebarVaults = ({
  page,
  morePages,
  personal,
  current,
  limit = SIDEBAR_VAULTS_LIMIT,
}: SidebarVaultsInput): SidebarVaults => {
  const own = page.find((vault) => vault.personal) ?? personal ?? undefined;
  const ordered = own
    ? [own, ...page.filter((vault) => vault.id !== own.id)]
    : [...page];
  const rows = ordered.slice(0, limit);
  if (current && !rows.some((vault) => vault.id === current.id)) {
    rows.push(current);
  }
  const shown = new Set(rows.map((vault) => vault.id));
  return {
    rows,
    more: morePages || ordered.some((vault) => !shown.has(vault.id)),
  };
};
