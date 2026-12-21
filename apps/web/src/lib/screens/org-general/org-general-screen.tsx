"use client";

import { SettingsLine } from "@/lib/screens/settings/settings-line";
import { LeaveOrgCard } from "@private/org-leave";
import { OrgLogoCard, orgLogoPresent } from "@private/org-logo";
import { useMe } from "@/hooks/use-me";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { DeleteOrgCard } from "./delete-org-card";
import { OrgGeneralSkeleton } from "./org-general-skeleton";
import { orgGeneralLine } from "./org-general-words";
import { OrgNameCard } from "./org-name-card";

export interface OrgGeneralScreenProps {
  orgId: string;
}

/**
 * Settings > General, for every member: the organization's name, its logo
 * where the build has logos, leaving it where the build has members, and,
 * for the owner, deleting it. Only the owner renames it or changes its
 * logo. The name and the role come from `/v2/me`, the read every `/o` page
 * already makes. The API checks the role again on every write.
 */
export const OrgGeneralScreen = ({ orgId }: OrgGeneralScreenProps) => {
  const me = useMe();
  if (me.isPending) return <OrgGeneralSkeleton />;
  if (me.isError)
    return (
      <ScreenError
        title="Could not load this page"
        requestId={requestIdOf(me.error)}
        onRetry={() => void me.refetch()}
        retrying={me.isFetching}
      />
    );
  const org = me.data.organizations.find((o) => o.id === orgId);
  if (!org) return <ScreenNotFound />;
  const isOwner = org.role === "owner";

  return (
    <div className="flex flex-col gap-6">
      <SettingsLine>{orgGeneralLine(orgLogoPresent, isOwner)}</SettingsLine>
      <OrgNameCard
        key={org.name}
        orgId={orgId}
        name={org.name}
        canRename={isOwner}
      />
      {/* The logo the organization menu draws, where the build has one. */}
      <OrgLogoCard
        orgId={orgId}
        name={org.name}
        logoUrl={org.logoUrl}
        canChange={isOwner}
      />
      <LeaveOrgCard orgId={orgId} orgName={org.name} isOwner={isOwner} />
      {isOwner ? <DeleteOrgCard orgId={orgId} name={org.name} /> : null}
    </div>
  );
};
