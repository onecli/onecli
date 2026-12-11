"use client";

import { SlidingNav } from "@/lib/components/sliding-tabs-list";
import { screenPath, usageActivityPath } from "@/lib/navigation";
import { USAGE_PAGES, type UsagePage } from "./usage-pages";

export interface UsageNavProps {
  orgId: string;
  /** The page this nav sits on. */
  current: UsagePage;
  /** The page's filters. The two both pages have go along: `vault` and
   *  `session`. */
  filters: URLSearchParams;
}

const KEPT = ["vault", "session"] as const;

/**
 * Summary | Activity: two pages over the same requests, the counts and
 * the log. Links, not tabs, since each is its own address. The Vault and
 * Agent session filters go along.
 */
export const UsageNav = ({ orgId, current, filters }: UsageNavProps) => {
  const query = new URLSearchParams();
  for (const key of KEPT) {
    const value = filters.get(key);
    if (value) query.set(key, value);
  }
  const qs = query.toString();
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
