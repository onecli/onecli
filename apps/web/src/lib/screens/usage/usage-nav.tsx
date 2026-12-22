"use client";

import { SlidingNav } from "@/lib/components/sliding-tabs-list";
import { screenPath, usageActivityPath } from "@/lib/navigation";
import { USAGE_PAGES, type UsagePage } from "./usage-pages";

export interface UsageNavProps {
  orgId: string;
  /** The page this nav sits on. */
  current: UsagePage;
  /** The page's filters. The one both pages have goes along: `vault`. */
  filters: URLSearchParams;
}

/**
 * Summary | Activity: two pages over the same requests, the counts and
 * the log. Links, not tabs, since each is its own address. The Vault
 * filter goes along; each page's time and the log's other filters are
 * its own.
 */
export const UsageNav = ({ orgId, current, filters }: UsageNavProps) => {
  const vault = filters.get("vault");
  const qs = vault ? new URLSearchParams({ vault }).toString() : "";
  const hrefOf = (page: UsagePage) => {
    const path =
      page === "activity"
        ? usageActivityPath(orgId)
        : screenPath(orgId, "usage");
    return qs ? `${path}?${qs}` : path;
  };
  return (
    <SlidingNav
      label="Usage pages"
      className="w-full"
      current={current}
      links={USAGE_PAGES.map(({ page, label }) => ({
        key: page,
        label,
        href: hrefOf(page),
      }))}
    />
  );
};
