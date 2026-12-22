import { redirect } from "next/navigation";
import { getServerSession } from "@/lib/auth/server";
import { canCreateOrganization } from "@onecli/api/services/organization-lifecycle";
import { membersServerPresent } from "@private/sharing-server";
import { AvailableOnCloudCard } from "@/lib/components/available-on-cloud-card";
import { DefaultHomeRedirect } from "@/lib/dashboard/default-home-redirect";
import { CreateOrgForm } from "./_components/create-org-form";

export default async function CreateOrgPage() {
  const session = await getServerSession();
  if (!session) redirect("/auth/login");

  // At the org cap, explain rather than bounce. Without the members piece the
  // cap is the one-org clamp, so the honest answer is where more are. With
  // it, send them to their default org, since a form whose submit
  // can only fail helps nobody.
  if (!(await canCreateOrganization(session.id))) {
    if (!membersServerPresent) {
      return (
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="w-full max-w-md">
            <AvailableOnCloudCard>
              Run more than one organization side by side and switch between
              them.
            </AvailableOnCloudCard>
          </div>
        </div>
      );
    }
    // To the person's default org, picked in the browser from /v2/me.
    return <DefaultHomeRedirect noOrg="/" />;
  }

  return <CreateOrgForm />;
}
