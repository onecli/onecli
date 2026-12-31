import { LiveChanges } from "./_components/live-changes";
import { OrgBanners } from "@private/org-banners";
import { SetDefaultOrgCookie } from "@/lib/dashboard/set-default-org-cookie";
import { FeatureGateProvider } from "@/lib/feature-gate";
import { OrgGate } from "./_components/org-gate";

interface Props {
  children: React.ReactNode;
  params: Promise<{ orgId: string }>;
}

/**
 * The screens of one organization. No database read here: `OrgGate`
 * asks `/v2/me`, and each screen reads `/v2` through its own hook. A member
 * sees the build's banners (a failed payment, credits running out) above
 * every screen, a build without them draws nothing there. The feature gate wraps every screen, so a
 * control the organization's plan lacks shows its lock before anyone uses it.
 */
export default async function ScreensLayout({ children, params }: Props) {
  const { orgId } = await params;
  return (
    <>
      <SetDefaultOrgCookie orgId={orgId} />
      <OrgGate orgId={orgId}>
        <FeatureGateProvider>
          <LiveChanges />
          <OrgBanners />
          {children}
        </FeatureGateProvider>
      </OrgGate>
    </>
  );
}
