"use client";

import { SettingsLine } from "@/lib/screens/settings/settings-line";
import { OrgLogoCard, orgLogoPresent } from "@private/org-logo";
import { useMe } from "@/hooks/use-me";
import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";
import { requestIdOf } from "@/lib/screens/refusals";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";
import { DeleteOrgCard } from "./delete-org-card";
import { OrgNameCard } from "./org-name-card";

export interface OrgGeneralScreenProps {
  orgId: string;
}

/**
 * Settings > General: the organization's name, its logo where the build
 * has logos, and deleting it. Admins only: a member gets the same "not
 * found" as a stranger, so the page does not say it exists. The name and
 * the role come from `/v2/me`, the read every `/o` page already makes. The
 * API checks the role again on every write.
 */
export const OrgGeneralScreen = ({ orgId }: OrgGeneralScreenProps) => {
  const me = useMe();
  if (me.isPending) return <SectionSkeleton label="Loading" />;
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
  if (!org || org.role === "member") return <ScreenNotFound />;
  const isOwner = org.role === "owner";

  return (
    <div className="flex flex-col gap-6">
      <SettingsLine>
        {orgLogoPresent
          ? "The organization's name, its logo, and deleting it."
          : "The organization's name, and deleting it."}
      </SettingsLine>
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
      {isOwner ? <DeleteOrgCard orgId={orgId} name={org.name} /> : null}
    </div>
  );
};
