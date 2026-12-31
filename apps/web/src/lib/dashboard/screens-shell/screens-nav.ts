import {
  Bot,
  ChartColumn,
  IdCard,
  KeyRound,
  LayoutGrid,
  LockKeyhole,
  type LucideIcon,
} from "lucide-react";
import {
  isScreensPath,
  orgHomePath,
  SCREENS_PATH_RE,
  screenPath,
  screensVaultPage,
  vaultPath,
  type VaultPage,
} from "@/lib/navigation";

/**
 * The sidebar's rows. The first five are the open vault's pages: a session
 * sits under Agent sessions, a service under Services, a machine under
 * Access. Usage is the organization's, and the one organization row every
 * build draws. Activity is a tab of Usage.
 */
export type ScreensNavId =
  | "overview"
  | "services"
  | "secret-managers"
  | "access"
  | "sessions"
  | "usage";

export interface ScreensNavRow {
  id: ScreensNavId;
  title: string;
  icon: LucideIcon;
  href: string;
}

const VAULT_ROWS: readonly {
  id: Exclude<ScreensNavId, "usage">;
  title: string;
  icon: LucideIcon;
  page: VaultPage;
}[] = [
  { id: "overview", title: "Overview", icon: LayoutGrid, page: "" },
  { id: "sessions", title: "Agent sessions", icon: Bot, page: "sessions" },
  { id: "services", title: "Services", icon: KeyRound, page: "services" },
  {
    id: "secret-managers",
    title: "Secret managers",
    icon: LockKeyhole,
    page: "secret-managers",
  },
  { id: "access", title: "Access", icon: IdCard, page: "access" },
];

/** The vault rows' ids, in order: for a picture of the rows before they
 *  draw. */
export const SCREENS_NAV_IDS: readonly ScreensNavId[] = VAULT_ROWS.map(
  (row) => row.id,
);

/**
 * The open vault's rows, in order. With no vault known yet (a first visit
 * that landed on an organization page), each leads to `/o/<orgId>`, which
 * forwards to a vault.
 */
export const screensNavRows = (
  orgId: string,
  vaultId: string | null,
): ScreensNavRow[] =>
  VAULT_ROWS.map(({ id, title, icon, page }) => ({
    id,
    title,
    icon,
    href:
      vaultId === null ? orgHomePath(orgId) : vaultPath(orgId, vaultId, page),
  }));

/** The organization's Usage row. */
export const usageNavRow = (orgId: string): ScreensNavRow => ({
  id: "usage",
  title: "Usage",
  icon: ChartColumn,
  href: screenPath(orgId, "usage"),
});

/** The row that owns `pathname`, or null (All vaults, settings, or not a
 *  dashboard screen). */
export const activeScreensNavId = (pathname: string): ScreensNavId | null => {
  if (!isScreensPath(pathname)) return null;
  const page = screensVaultPage(pathname);
  if (page !== null)
    return VAULT_ROWS.find((row) => row.page === page)?.id ?? null;
  const rest = pathname.replace(SCREENS_PATH_RE, "");
  return /^\/usage(?:\/|$)/.test(rest) ? "usage" : null;
};
