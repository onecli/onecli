import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { TrailSkeleton } from "@/lib/screens/skeletons/trail-skeleton";
import { OrgAppBodySkeleton } from "./org-app-body-skeleton";

/** One app's page in Settings while it loads: the trail, then the app's
 *  own wait. */
export const OrgAppSkeleton = () => (
  <ScreenSkeleton label="Loading this app">
    <TrailSkeleton />
    <OrgAppBodySkeleton />
  </ScreenSkeleton>
);
