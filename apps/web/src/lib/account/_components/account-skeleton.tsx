import { PageHeader } from "@dashboard/page-header";
import { showsPasswordSignIn } from "@private/password-sign-in";
import { ScreenSkeleton } from "@/lib/screens/skeletons/screen-skeleton";
import { AccountSectionsSkeleton } from "./account-sections-skeleton";

/**
 * `/account` while it loads, shaped like `AccountProfilePage`: its real
 * header (it never changes), then the sections this build draws, each
 * with its card's own skeleton.
 */
export const AccountSkeleton = () => (
  <ScreenSkeleton label="Loading your account">
    <PageHeader
      title="Account"
      description="How you appear to teammates and agents."
    />
    <AccountSectionsSkeleton showsPassword={showsPasswordSignIn()} />
  </ScreenSkeleton>
);
