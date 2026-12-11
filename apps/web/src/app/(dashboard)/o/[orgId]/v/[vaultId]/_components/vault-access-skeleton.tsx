"use client";

import { PageHeader } from "@dashboard/page-header";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import {
  ACCESS_INTRO,
  ACCESS_TAB_WORDS,
  ACCESS_TITLE,
} from "@/lib/screens/access/access-words";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TableSkeleton } from "@/lib/screens/skeletons/table-skeleton";
import { SHOWN_ACCESS_TABS } from "./access-tabs";

/**
 * A vault's Access while it loads, shaped like `VaultAccessScreen`: the
 * title with its line, the tab words on their full-width bar, then the
 * list. A client component, so the tabs are the ones this build draws.
 */
export const VaultAccessSkeleton = () => (
  <ScreenSkeleton label="Loading access">
    <PageHeader title={ACCESS_TITLE} description={ACCESS_INTRO} />
    <div className="flex flex-col gap-4">
      <SlidingBarSkeleton
        labels={SHOWN_ACCESS_TABS.map((tab) => ACCESS_TAB_WORDS[tab])}
        className="w-full"
      />
      <TableSkeleton rows={3} />
    </div>
  </ScreenSkeleton>
);
