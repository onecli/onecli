"use client";

import { screenPath } from "@/lib/navigation";
import { SlidingNav } from "@/lib/components/sliding-tabs-list";

export interface UsageNavProps {
  orgId: string;
  /** The page this nav sits on. */
  current: "usage" | "activity";
  /** The filters, carried to both pages: `vault`, `agent`. */
  filters: URLSearchParams;
}

const KEPT = ["vault", "agent"] as const;

/** A page's address with only the shared filters kept. */
const navHref = (
  orgId: string,
  page: "usage" | "activity",
  filters: URLSearchParams,
): string => {
  const query = new URLSearchParams();
  for (const key of KEPT) {
    const value = filters.get(key);
    if (value) query.set(key, value);
  }
  const qs = query.toString();
  return qs ? `${screenPath(orgId, page)}?${qs}` : screenPath(orgId, page);
};

const PAGES = [
  { page: "usage", label: "Dashboard" },
  { page: "activity", label: "Activity" },
] as const;

/**
 * Dashboard | Activity: two pages over the same requests. Links, not tabs,
 * since each is its own address. The Vault and Agent filters go along.
 */
export const UsageNav = ({ orgId, current, filters }: UsageNavProps) => (
  <SlidingNav
    label="Usage pages"
    className="w-fit shrink-0"
    current={current}
    links={PAGES.map(({ page, label }) => ({
      key: page,
      label,
      href: navHref(orgId, page, filters),
    }))}
  />
);
