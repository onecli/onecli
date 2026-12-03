"use client";

import { usePathname } from "next/navigation";
import { SlidingNav } from "@/lib/components/sliding-tabs-list";
import { screenPath } from "@/lib/navigation";
import { SETTINGS_PAGES } from "./settings-pages";

export interface SettingsTabsProps {
  orgId: string;
}

/**
 * The page of Settings the pathname is on: the entry whose route the path
 * starts with, so `settings/apps/<provider>` keeps Apps selected. Null off
 * every page (the index, or Plan).
 */
export const settingsTabFrom = (
  orgId: string,
  pathname: string,
): string | null => {
  const hit = SETTINGS_PAGES.find((entry) => {
    const href = screenPath(orgId, entry.page);
    return pathname === href || pathname.startsWith(`${href}/`);
  });
  return hit?.page ?? null;
};

/**
 * The bar under "Settings": one link a page, in `SETTINGS_PAGES` order.
 * Each is its own address, so links, not tabs (no tab panel to point at):
 * the open one is read from the pathname and marked as the current page.
 */
export const SettingsTabs = ({ orgId }: SettingsTabsProps) => {
  const pathname = usePathname();
  // Six links pass a phone's width: the bar scrolls in its own box, never
  // the page.
  return (
    <SlidingNav
      label="Settings pages"
      current={settingsTabFrom(orgId, pathname)}
      links={SETTINGS_PAGES.map((entry) => ({
        key: entry.page,
        label: entry.title,
        href: screenPath(orgId, entry.page),
      }))}
    />
  );
};
