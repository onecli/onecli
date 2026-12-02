import {
  Bot,
  ChartColumn,
  LayoutGrid,
  Lock,
  type LucideIcon,
} from "lucide-react";
import {
  isScreensPath,
  SCREENS_PATH_RE,
  screenPath,
  type ScreenPage,
} from "@/lib/navigation";

/**
 * The 3.0 sidebar's page rows. A vault and an item sit under Vaults. An
 * agent sits under Agents, which lists every vault's agents. Activity has
 * no row of its own: pages link to it (the "Requests today" tile, "All
 * activity"), and it lights the Usage row.
 */
export type ScreensNavId = "overview" | "vaults" | "agents" | "usage";

export interface ScreensNavRow {
  id: ScreensNavId;
  title: string;
  icon: LucideIcon;
  href: string;
}

const ROWS: readonly {
  id: ScreensNavId;
  title: string;
  icon: LucideIcon;
  page: ScreenPage;
  /** Matches what follows `/o/<orgId>` on the pages this row owns. */
  owns: RegExp;
}[] = [
  { id: "overview", title: "Overview", icon: LayoutGrid, page: "", owns: /^$/ },
  {
    id: "vaults",
    title: "Vaults",
    icon: Lock,
    page: "vaults",
    owns: /^\/(?:vaults|v|i)(?:\/|$)/,
  },
  {
    id: "agents",
    title: "Agents",
    icon: Bot,
    page: "agents",
    owns: /^\/(?:agents|a)(?:\/|$)/,
  },
  {
    id: "usage",
    title: "Usage",
    icon: ChartColumn,
    page: "usage",
    owns: /^\/(?:usage|activity)(?:\/|$)/,
  },
];

/** The rows' ids, in order: for a picture of the rows before they draw. */
export const SCREENS_NAV_IDS: readonly ScreensNavId[] = ROWS.map(
  (row) => row.id,
);

/** The rows for one organization, in order. */
export const screensNavRows = (orgId: string): ScreensNavRow[] =>
  ROWS.map(({ id, title, icon, page }) => ({
    id,
    title,
    icon,
    href: screenPath(orgId, page),
  }));

/** The row that owns `pathname`, or null (settings, or not a 3.0 screen). */
export const activeScreensNavId = (pathname: string): ScreensNavId | null => {
  if (!isScreensPath(pathname)) return null;
  const rest = pathname.replace(SCREENS_PATH_RE, "").replace(/\/+$/, "");
  return ROWS.find((row) => row.owns.test(rest))?.id ?? null;
};
