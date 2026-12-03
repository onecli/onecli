"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarHeader,
  SidebarMenu,
  useSidebar,
} from "@onecli/ui/components/sidebar";
import { OrgNavSection } from "@private/org-nav";
import { OrgSearchRow } from "@private/org-search-row";
import { BrandMark } from "@/lib/components/brand-mark";
import { BrandWordmark } from "@/lib/components/brand-wordmark";
import { screenPath } from "@/lib/navigation";
import { ScreensAccountMenu } from "./screens-account-menu";
import { ScreensHelpLinks } from "./screens-help-links";
import { activeScreensNavId, screensNavRows } from "./screens-nav";
import { ScreensNavLink } from "./screens-nav-link";
import { ScreensVaultsRow } from "./screens-vaults-row";

export interface ScreensSidebarProps {
  orgId: string;
}

/**
 * The 3.0 sidebar: the logo, the row under it (Search, beside the build's
 * organization switcher where there is one), the pages (with the person's
 * vaults under Vaults), Docs, and the account at the bottom. It folds to
 * icons on a wide screen and is a sheet on a small one.
 *
 * It outlives the page, so what it holds of one organization (a dialog
 * left open, an invite half made) starts fresh in the next: its content
 * and footer are keyed by the organization. The row under the logo is
 * not, so the switcher keeps the focus it had.
 */
export const ScreensSidebar = ({ orgId }: ScreensSidebarProps) => {
  const active = activeScreensNavId(usePathname());
  const { setOpenMobile } = useSidebar();
  return (
    <Sidebar collapsible="icon" role="complementary" aria-label="Sidebar">
      <SidebarHeader>
        <Link
          href={screenPath(orgId)}
          aria-label="OneCLI, overview"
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
        <OrgSearchRow orgId={orgId} />
      </SidebarHeader>
      <SidebarContent key={`content:${orgId}`} className="pt-4">
        <SidebarGroup>
          <SidebarGroupContent>
            <nav aria-label="Pages">
              <SidebarMenu>
                {screensNavRows(orgId).map((row) =>
                  row.id === "vaults" ? (
                    <ScreensVaultsRow
                      key={row.id}
                      orgId={orgId}
                      row={row}
                      active={row.id === active}
                    />
                  ) : (
                    <ScreensNavLink
                      key={row.id}
                      row={row}
                      active={row.id === active}
                    />
                  ),
                )}
              </SidebarMenu>
            </nav>
          </SidebarGroupContent>
        </SidebarGroup>
        <OrgNavSection orgId={orgId} />
      </SidebarContent>
      <SidebarFooter key={`footer:${orgId}`} className="gap-3 pb-6">
        <ScreensHelpLinks />
        <ScreensAccountMenu orgId={orgId} />
      </SidebarFooter>
    </Sidebar>
  );
};
