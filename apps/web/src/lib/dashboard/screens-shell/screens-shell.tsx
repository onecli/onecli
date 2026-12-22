"use client";

import { usePathname } from "next/navigation";
import { SidebarInset, SidebarProvider } from "@onecli/ui/components/sidebar";
import { useMe } from "@/hooks/use-me";
import {
  pickDefaultOrg,
  readDefaultOrgCookie,
} from "@/lib/auth/default-org-client";
import { isAccountPath } from "@/lib/dashboard/redirect-only-routes";
import { screensOrgId } from "@/lib/navigation";
import { ScreensSidebar } from "./screens-sidebar";
import { ScreensSidebarSkeleton } from "./screens-sidebar-skeleton";
import { ScreensTopBar } from "./screens-top-bar";

/**
 * The shell of the organization's screens (`/o/<orgId>/...`) and the profile
 * (`/account`): the sidebar, the top bar and the page. Every dashboard
 * page draws it.
 *
 * `/account` names no organization, so its sidebar is the person's default
 * one, picked as `/org` picks it: the one last opened while still theirs,
 * else their oldest. A person with no organization gets no sidebar there.
 * Until `/v2/me` says which, the sidebar's skeleton holds its place, so
 * the page does not move sideways when it comes.
 */
export const ScreensShell = ({ children }: { children: React.ReactNode }) => {
  const pathname = usePathname();
  const onAccount = isAccountPath(pathname);
  const me = useMe();
  const accountOrg =
    onAccount && me.data
      ? (pickDefaultOrg(me.data.organizations, readDefaultOrgCookie())?.id ??
        null)
      : null;
  const orgId = screensOrgId(pathname) ?? accountOrg;
  return (
    <SidebarProvider>
      <a
        href="#main"
        className="bg-background focus-visible:ring-ring sr-only z-50 rounded-md text-sm font-medium focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:px-3 focus:py-2 focus-visible:ring-2"
      >
        Skip to content
      </a>
      {orgId !== null && <ScreensSidebar orgId={orgId} />}
      {orgId === null && onAccount && me.isPending && (
        <ScreensSidebarSkeleton />
      )}
      <SidebarInset id="main" tabIndex={-1} className="min-w-0 outline-none">
        <ScreensTopBar orgId={orgId} />
        <div className="mx-auto w-full max-w-6xl min-w-0 p-4 sm:p-6">
          {children}
        </div>
      </SidebarInset>
    </SidebarProvider>
  );
};
