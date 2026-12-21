import { PageHeader } from "@dashboard/page-header";
import { Plus } from "lucide-react";
import { ButtonSkeleton } from "@/lib/components/button-skeleton";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { SessionListSkeleton } from "@/lib/screens/sessions/session-list-skeleton";

/**
 * A vault's Agent sessions while it loads, shaped like
 * `VaultSessionsScreen`: the title, then the list's own skeleton with New
 * agent session at the end of the tabs' line.
 */
export const VaultSessionsSkeleton = () => (
  <ScreenSkeleton label="Loading agent sessions">
    <PageHeader title="Agent sessions" about="sessions" />
    <SessionListSkeleton
      // New agent session at the button's own size: on a phone it stands
      // on its own line, at the end, under the search.
      toolbarEnd={<ButtonSkeleton label="New agent session" icon={Plus} />}
    />
  </ScreenSkeleton>
);
