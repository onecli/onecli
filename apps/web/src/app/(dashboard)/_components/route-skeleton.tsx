import { AccountSkeleton } from "@/lib/account/_components/account-skeleton";
import {
  GroupsScreenSkeleton,
  SharedServicesScreenSkeleton,
  SignInScreenSkeleton,
} from "@private/settings-skeletons";
import { KeysScreenSkeleton } from "@/lib/screens/keys/keys-screen-skeleton";
import { OrgAppSkeleton } from "@/lib/screens/org-apps/org-app-skeleton";
import { OrgAppsSkeleton } from "@/lib/screens/org-apps/org-apps-skeleton";
import { OrgMcpAppsSkeleton } from "@/lib/screens/org-mcp-apps/org-mcp-apps-skeleton";
import { OrgGeneralSkeleton } from "@/lib/screens/org-general/org-general-skeleton";
import { OrgRulesSkeleton } from "@/lib/screens/org-rules/org-rules-skeleton";
import { SettingsSkeleton } from "@/lib/screens/settings/settings-skeleton";
import { SharedServiceSkeleton } from "@/lib/screens/settings/shared-service-skeleton";
import { MembersSkeleton } from "@/lib/screens/team/members-skeleton";
import { PlanSkeleton } from "../o/[orgId]/settings/plan/_components/plan-skeleton";
import { UsageActivitySkeleton } from "../o/[orgId]/usage/activity/_components/usage-activity-skeleton";
import { UsageScreenSkeleton } from "../o/[orgId]/usage/_components/usage-screen-skeleton";
import { MachineScreenSkeleton } from "../o/[orgId]/v/[vaultId]/access/machines/[machineId]/_components/machine-screen-skeleton";
import { VaultAccessSkeleton } from "../o/[orgId]/v/[vaultId]/_components/vault-access-skeleton";
import { VaultOverviewSkeleton } from "../o/[orgId]/v/[vaultId]/_components/vault-overview-skeleton";
import { VaultSecretManagersSkeleton } from "../o/[orgId]/v/[vaultId]/_components/vault-secret-managers-skeleton";
import { VaultServicesSkeleton } from "../o/[orgId]/v/[vaultId]/_components/vault-services-skeleton";
import { VaultSessionsSkeleton } from "../o/[orgId]/v/[vaultId]/_components/vault-sessions-skeleton";
import { VaultsScreenSkeleton } from "../o/[orgId]/vaults/_components/vaults-screen-skeleton";

interface RouteMatch {
  orgId: string;
  pathname: string;
}

type Draw = (match: RouteMatch) => React.ReactNode;

/** A Settings tab: the Settings title and tab bar around the tab's body. */
const settingsTab = (body: React.ReactNode): Draw => {
  const draw: Draw = ({ orgId, pathname }) => (
    <SettingsSkeleton orgId={orgId} pathname={pathname}>
      {body}
    </SettingsSkeleton>
  );
  return draw;
};

/**
 * Each page's picture, the one its `loading.tsx` draws (a Settings tab's
 * inside the Settings layout's title and tabs), by its address. A `[name]`
 * segment stands for any one segment.
 */
const ROUTES: ReadonlyArray<readonly [string, Draw]> = [
  ["/account", () => <AccountSkeleton />],
  ["/account/preferences", () => <AccountSkeleton />],
  ["/o/[orgId]/vaults", () => <VaultsScreenSkeleton />],
  ["/o/[orgId]/usage", () => <UsageScreenSkeleton />],
  ["/o/[orgId]/usage/activity", () => <UsageActivitySkeleton />],
  ["/o/[orgId]/settings/members", () => <MembersSkeleton />],
  ["/o/[orgId]/settings/plan", () => <PlanSkeleton />],
  ["/o/[orgId]/settings/general", settingsTab(<OrgGeneralSkeleton />)],
  ["/o/[orgId]/settings/groups", settingsTab(<GroupsScreenSkeleton />)],
  [
    "/o/[orgId]/settings/shared-services",
    settingsTab(<SharedServicesScreenSkeleton />),
  ],
  [
    "/o/[orgId]/settings/shared-services/[serviceId]",
    settingsTab(<SharedServiceSkeleton />),
  ],
  ["/o/[orgId]/settings/apps", settingsTab(<OrgAppsSkeleton />)],
  ["/o/[orgId]/settings/apps/[provider]", settingsTab(<OrgAppSkeleton />)],
  ["/o/[orgId]/settings/rules", settingsTab(<OrgRulesSkeleton />)],
  ["/o/[orgId]/settings/mcp", settingsTab(<OrgMcpAppsSkeleton />)],
  ["/o/[orgId]/settings/api-keys", settingsTab(<KeysScreenSkeleton />)],
  ["/o/[orgId]/settings/sign-in", settingsTab(<SignInScreenSkeleton />)],
  ["/o/[orgId]/v/[vaultId]", () => <VaultOverviewSkeleton />],
  ["/o/[orgId]/v/[vaultId]/sessions", () => <VaultSessionsSkeleton />],
  ["/o/[orgId]/v/[vaultId]/services", () => <VaultServicesSkeleton />],
  [
    "/o/[orgId]/v/[vaultId]/secret-managers",
    () => <VaultSecretManagersSkeleton />,
  ],
  ["/o/[orgId]/v/[vaultId]/access", () => <VaultAccessSkeleton />],
  [
    "/o/[orgId]/v/[vaultId]/access/machines/[machineId]",
    () => <MachineScreenSkeleton />,
  ],
];

/** Every address with a picture of its own, for the test that keeps this
 *  list and the `loading.tsx` files the same. */
export const ROUTE_SKELETON_PATTERNS = ROUTES.map(([route]) => route);

const segmentsOf = (path: string) => path.split("/").filter(Boolean);

const matches = (route: string, path: readonly string[]) => {
  const parts = segmentsOf(route);
  return (
    parts.length === path.length &&
    parts.every((part, index) => part.startsWith("[") || part === path[index])
  );
};

/**
 * The picture of the page at `pathname`, for the dashboard to draw while
 * it opens (sign-in and the session check), so a first load starts on the
 * page's own skeleton and the page lands where it stood. Undefined for an
 * address with no page of its own: the caller's generic skeleton then.
 */
export const routeSkeleton = (pathname: string): React.ReactNode => {
  const path = segmentsOf(pathname);
  const hit = ROUTES.find(([route]) => matches(route, path));
  if (!hit) return undefined;
  const [, draw] = hit;
  // `/o/<orgId>/...`: the organization is the second segment.
  return draw({ orgId: path[1] ?? "", pathname });
};
