import type { ScreenPage } from "@/lib/navigation";

/**
 * The pages of Settings on the 3.0 screens, in the order the tab bar shows
 * them. A page is added here when its route exists, so the bar never
 * links to a page that is not there.
 */
export interface SettingsPageEntry {
  page: ScreenPage;
  title: string;
}

export const SETTINGS_PAGES: readonly SettingsPageEntry[] = [
  { page: "settings/general", title: "General" },
  { page: "settings/groups", title: "Groups" },
  { page: "settings/shared-items", title: "Shared items" },
  { page: "settings/apps", title: "App config" },
  { page: "settings/rules", title: "Rules" },
  { page: "settings/api-keys", title: "API keys" },
  { page: "settings/sign-in", title: "Sign-in" },
];
