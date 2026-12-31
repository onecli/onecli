import type { ScreenPage } from "@/lib/navigation";

/**
 * The pages of Settings, in the order the tab bar shows
 * them. A page is added here when its route exists, so the bar never
 * links to a page that is not there.
 */
export interface SettingsPageEntry {
  page: ScreenPage;
  title: string;
  /** Only admins and the owner can use it, so a member gets no tab. */
  adminOnly?: true;
}

export const SETTINGS_PAGES: readonly SettingsPageEntry[] = [
  { page: "settings/general", title: "General" },
  { page: "settings/groups", title: "Groups", adminOnly: true },
  {
    page: "settings/shared-services",
    title: "Shared services",
    adminOnly: true,
  },
  { page: "settings/apps", title: "App config", adminOnly: true },
  { page: "settings/rules", title: "Rules", adminOnly: true },
  { page: "settings/mcp", title: "MCP", adminOnly: true },
  { page: "settings/api-keys", title: "API keys" },
  { page: "settings/sign-in", title: "Sign-in", adminOnly: true },
];

/** The pages a viewer gets a tab for. A member, and a viewer `/v2/me` has
 *  not named yet, gets only the pages a member can use. */
export const settingsPagesFor = (
  isAdmin: boolean,
): readonly SettingsPageEntry[] =>
  SETTINGS_PAGES.filter((entry) => isAdmin || !entry.adminOnly);
