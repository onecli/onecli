"use client";

import { usePathname } from "next/navigation";
import { Lock } from "lucide-react";
import { settingsPageFeatures } from "@private/plans";
import { useMe } from "@/hooks/use-me";
import { SlidingNav } from "@/lib/components/sliding-tabs-list";
import { useFeatureGate } from "@/lib/feature-gate";
import { screenPath, type ScreenPage } from "@/lib/navigation";
import { SETTINGS_PAGES, settingsPagesFor } from "./settings-pages";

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

/** A lock after a tab whose page the organization's plan does not have. */
const PlanLock = ({ words }: { words: string }) => (
  <>
    <Lock className="size-3.5" aria-hidden="true" />
    <span className="sr-only">, {words}</span>
  </>
);

/**
 * The bar under "Settings": one link a page, in `SETTINGS_PAGES` order.
 * Each is its own address, so links, not tabs (no tab panel to point at):
 * the open one is read from the pathname and marked as the current page. A
 * member gets only the pages a member can use (and so does a viewer
 * `/v2/me` has not named yet). A tab carries a lock when the plan has none
 * of its page's features; the link still opens the page, where the plan
 * card says what it needs.
 */
export const SettingsTabs = ({ orgId }: SettingsTabsProps) => {
  const pathname = usePathname();
  const { isLocked, words } = useFeatureGate();
  const role = useMe().data?.organizations.find((o) => o.id === orgId)?.role;
  const isAdmin = role === "owner" || role === "admin";
  const locked = (page: ScreenPage) => {
    const features = settingsPageFeatures[page] ?? [];
    return features.length > 0 && features.every(isLocked);
  };
  // Six links pass a phone's width: the bar scrolls in its own box, never
  // the page.
  return (
    <SlidingNav
      label="Settings pages"
      current={settingsTabFrom(orgId, pathname)}
      links={settingsPagesFor(isAdmin).map((entry) => ({
        key: entry.page,
        label: entry.title,
        href: screenPath(orgId, entry.page),
        trailing: locked(entry.page) ? (
          <PlanLock words={words.locked} />
        ) : undefined,
      }))}
    />
  );
};
