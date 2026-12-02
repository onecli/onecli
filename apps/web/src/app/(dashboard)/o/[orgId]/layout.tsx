import { OrgBanners } from "@private/org-banners";
import { SetDefaultOrgCookie } from "@/lib/dashboard/set-default-org-cookie";
import { AgentConnectedBanner } from "./_components/agent-connected-banner";
import { OrgGate } from "./_components/org-gate";

interface Props {
  children: React.ReactNode;
  params: Promise<{ orgId: string }>;
}

/**
 * The 3.0 screens of one organization. No database read here: `OrgGate`
 * asks `/v2/me`, and each screen reads `/v2` through its own hook. A member
 * sees the build's banners (a failed payment, credits running out) above
 * every screen, a build without them draws nothing there, and then the
 * agents they just connected.
 */
export default async function ScreensLayout({ children, params }: Props) {
  const { orgId } = await params;
  return (
    <>
      <SetDefaultOrgCookie orgId={orgId} />
      <OrgGate orgId={orgId}>
        <OrgBanners />
        <AgentConnectedBanner orgId={orgId} />
        {children}
      </OrgGate>
    </>
  );
}
