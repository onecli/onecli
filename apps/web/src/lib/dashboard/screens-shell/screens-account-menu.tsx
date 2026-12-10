"use client";

import Link from "next/link";
import { ChevronsUpDown, Settings } from "lucide-react";
import { Avatar, AvatarFallback } from "@onecli/ui/components/avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@onecli/ui/components/sidebar";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useMe } from "@/hooks/use-me";
import { AccountMenuItems } from "@/lib/account/account-menu-items";
import { screenPath } from "@/lib/navigation";
import { getInitials } from "@/lib/user-display";

export interface ScreensAccountMenuProps {
  orgId: string;
}

/**
 * The sidebar's bottom row: the signed-in person and the organization on
 * screen, from `GET /v2/me`. Its menu opens the account and settings, picks
 * the theme and signs out (the rows `AccountMenuItems` shares with the
 * header of org creation). Switching organization is not here: it is the
 * top bar's (`@private/org-switcher`).
 */
export const ScreensAccountMenu = ({ orgId }: ScreensAccountMenuProps) => {
  const { data: me, isPending } = useMe();
  const { setOpenMobile } = useSidebar();

  if (isPending) {
    return (
      <div aria-busy="true" className="flex h-12 items-center gap-2 px-2">
        <span className="sr-only">Loading your account</span>
        <Skeleton className="size-8 shrink-0 rounded-lg" />
        <Skeleton className="h-4 flex-1 group-data-[collapsible=icon]:hidden" />
      </div>
    );
  }

  const name = me?.user.name ?? me?.user.email ?? "Account";
  const email = me?.user.email ?? null;
  const current = me?.organizations.find((org) => org.id === orgId);
  const closeMobile = () => setOpenMobile(false);

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size="lg"
              tooltip="Account"
              className="border-sidebar-border bg-background h-auto border py-2 group-data-[collapsible=icon]:border-0"
            >
              <Avatar aria-hidden="true" className="size-8 rounded-full">
                <AvatarFallback className="bg-primary text-primary-foreground rounded-full text-xs font-medium">
                  {getInitials(me?.user.name ?? null, email)}
                </AvatarFallback>
              </Avatar>
              <span className="grid min-w-0 flex-1 text-left leading-tight">
                {/* Both lines are cut to the sidebar's width: each title
                    carries all of it. */}
                <span
                  className="text-sidebar-accent-foreground truncate font-medium"
                  title={name}
                >
                  {name}
                </span>
                {current ? (
                  <span
                    className="text-muted-foreground truncate text-xs"
                    title={current.name}
                  >
                    {current.name}
                  </span>
                ) : null}
              </span>
              <ChevronsUpDown aria-hidden="true" className="ml-auto size-4" />
              {/* Named by what it shows (axe label-content-name-mismatch),
                  then what it opens. */}
              <span className="sr-only">, account menu</span>
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="top"
            align="start"
            className="w-(--radix-dropdown-menu-trigger-width) min-w-60 rounded-lg"
          >
            <AccountMenuItems
              name={name}
              email={email}
              onNavigate={closeMobile}
            >
              <DropdownMenuItem asChild>
                <Link
                  // Straight to the first page: `/settings` alone is a
                  // server redirect, one more round trip before it shows.
                  href={screenPath(orgId, "settings/general")}
                  onClick={closeMobile}
                >
                  <Settings aria-hidden="true" />
                  Settings
                </Link>
              </DropdownMenuItem>
            </AccountMenuItems>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  );
};
