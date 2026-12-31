"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarMenu,
  useSidebar,
} from "@onecli/ui/components/sidebar";
import { OrgNavRows } from "@private/org-nav";
import { useMe } from "@/hooks/use-me";
import { useVault } from "@/hooks/use-vaults";
import { BrandMark } from "@/lib/components/brand-mark";
import { BrandWordmark } from "@/lib/components/brand-wordmark";
import { orgHomePath, screensOrgId, vaultPath } from "@/lib/navigation";
import { ScreensAccountMenu } from "./screens-account-menu";
import { ScreensHelpLinks } from "./screens-help-links";
import { ScreensGetStarted } from "./screens-get-started";
import { activeScreensNavId, screensNavRows, usageNavRow } from "./screens-nav";
import { ScreensNavLink } from "./screens-nav-link";
import { useOpenVaultId } from "./use-open-vault";

export interface ScreensSidebarProps {
  orgId: string;
}

/**
 * The sidebar: the logo, one menu, Get started while the open vault needs
 * it, Docs, and the account at the bottom.
 * The menu's first five rows are the open vault's pages (the vault is
 * picked in the top bar). Under them, the organization's: Usage in every
 * build, then the rows the build adds (`@private/org-nav`). It folds to
 * icons on a wide screen and is a sheet on a small one.
 *
 * It outlives the page, so what it holds of one organization (a dialog
 * left open, an invite half made) starts fresh in the next: its content
 * and footer are keyed by the organization.
 */
export const ScreensSidebar = ({ orgId }: ScreensSidebarProps) => {
  const pathname = usePathname();
  const active = activeScreensNavId(pathname);
  const vaultId = useOpenVaultId(orgId);
  // Get started reads the organization's vault: only on its own pages,
  // where every call names it (`/account` names none).
  const onOrg = screensOrgId(pathname) === orgId;
  // The open vault has an app that must be signed in to again: Services
  // is marked until it is. Asked only once `/v2/me` has said the
  // organization is the person's, as the vault switcher does.
  const me = useMe();
  const onVault =
    onOrg &&
    vaultId !== null &&
    (me.data?.organizations.some((org) => org.id === orgId) ?? false);
  const vault = useVault(vaultId ?? "", { enabled: onVault });
  const needsSignIn = onVault && vault.data?.needsAttention === true;
  const { setOpenMobile } = useSidebar();
  const usage = usageNavRow(orgId);
  return (
    <Sidebar collapsible="icon" role="complementary" aria-label="Sidebar">
      <SidebarHeader>
        <Link
          href={vaultId ? vaultPath(orgId, vaultId) : orgHomePath(orgId)}
          aria-label="OneCLI, home"
          onClick={() => setOpenMobile(false)}
          className="focus-visible:ring-sidebar-ring flex h-12 items-center rounded-md px-2 outline-none focus-visible:ring-2 group-data-[collapsible=icon]:w-8 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0"
        >
          <BrandWordmark
            width={112}
            preload
            className="group-data-[collapsible=icon]:hidden"
          />
          {/* Folded to icons, the sidebar has room for the mark alone. */}
          <BrandMark className="text-primary hidden h-[15px] w-5 group-data-[collapsible=icon]:block" />
        </Link>
      </SidebarHeader>
      <SidebarContent key={`content:${orgId}`}>
        <SidebarGroup>
          <SidebarGroupLabel className="text-muted-foreground">
            Vault
          </SidebarGroupLabel>
          <SidebarGroupContent>
            <nav aria-label="Vault">
              <SidebarMenu>
                {screensNavRows(orgId, vaultId).map((row) => (
                  <ScreensNavLink
                    key={row.id}
                    row={row}
                    active={row.id === active}
                    attention={
                      row.id === "services" && needsSignIn
                        ? "an app needs a new sign-in"
                        : undefined
                    }
                  />
                ))}
              </SidebarMenu>
            </nav>
          </SidebarGroupContent>
        </SidebarGroup>
        <SidebarGroup className="mt-4">
          <SidebarGroupLabel className="text-muted-foreground">
            Organization
          </SidebarGroupLabel>
          <SidebarGroupContent>
            <nav aria-label="Organization">
              <SidebarMenu>
                <ScreensNavLink row={usage} active={active === "usage"} />
                <OrgNavRows orgId={orgId} />
              </SidebarMenu>
            </nav>
          </SidebarGroupContent>
        </SidebarGroup>
      </SidebarContent>
      <SidebarFooter key={`footer:${orgId}`} className="gap-3 pb-6">
        {onOrg && vaultId !== null ? (
          <ScreensGetStarted key={vaultId} orgId={orgId} vaultId={vaultId} />
        ) : null}
        <ScreensHelpLinks />
        <ScreensAccountMenu orgId={orgId} />
      </SidebarFooter>
    </Sidebar>
  );
};
