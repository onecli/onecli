"use client";

import { usePathname } from "next/navigation";
import { isRedirectOnlyPath } from "@/lib/dashboard/redirect-only-routes";
import { ScreensShellSkeleton } from "@/lib/dashboard/screens-shell/screens-shell-skeleton";
import { PendingLanding } from "./pending-landing";

/**
 * The dashboard while it gets ready to draw (sign-in resolving, the session
 * check, the home page working out where to land): the shell's skeleton,
 * shaped by the URL being opened, so a first load reads as one page filling
 * in, never a spinner, a blank shell and then a different skeleton.
 *
 * - The home page and an old address that only forwards (every `/w/` one
 *   included): `PendingLanding`, as their new page is not known until
 *   the server answers.
 * - A 3.0 screen (`/o/<orgId>/...`) or the profile (`/account`): the new
 *   shell's own skeleton.
 * - Anything else: the same, as every page that renders draws the new
 *   shell.
 */
export const PendingDashboard = () => {
  const pathname = usePathname();
  if (pathname === "/" || isRedirectOnlyPath(pathname)) {
    return <PendingLanding />;
  }
  return <ScreensShellSkeleton />;
};
