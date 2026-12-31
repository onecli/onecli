"use client";

import { PageHeader } from "@dashboard/page-header";
import { VaultUsersActionSkeleton } from "@private/vault-share";
import { SlidingBarSkeleton } from "@/lib/components/sliding-bar-skeleton";
import { TabsActionRowSkeleton } from "@/lib/components/tabs-action-row-skeleton";
import { AccessPeopleSkeleton } from "@/lib/screens/access/access-people-skeleton";
import {
  ACCESS_TAB_WORDS,
  ACCESS_TITLE,
} from "@/lib/screens/access/access-words";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { SHOWN_ACCESS_TABS } from "./access-tabs";

/**
 * A vault's Access while it loads, shaped like `VaultAccessScreen`: the
 * title with its line, the tab words on their line with Add people where
 * this build has it, then the people as the Users tab draws them while
 * they load. A client component, so the tabs are the ones this build
 * draws.
 */
export const VaultAccessSkeleton = () => (
  <ScreenSkeleton label="Loading access">
    <PageHeader title={ACCESS_TITLE} about="access" />
    <div className="flex flex-col gap-4">
      <TabsActionRowSkeleton
        tabs={
          <SlidingBarSkeleton
            labels={SHOWN_ACCESS_TABS.map((tab) => ACCESS_TAB_WORDS[tab])}
            className="w-full"
          />
        }
      >
        <VaultUsersActionSkeleton />
      </TabsActionRowSkeleton>
      <AccessPeopleSkeleton />
    </div>
  </ScreenSkeleton>
);
