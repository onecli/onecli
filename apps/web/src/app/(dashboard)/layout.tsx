"use client";

import { useEffect, useState, useRef, useCallback } from "react";
import { useRouter, usePathname } from "next/navigation";
import { useAuth } from "@/providers/auth-provider";
import { parkReturn } from "@/lib/auth/post-auth-return";
import { getDashboardRedirect } from "@/lib/dashboard/session-redirect";
import { apiFetch } from "@/lib/api-fetch";
import { ScreensShell } from "@/lib/dashboard/screens-shell/screens-shell";
import { PendingDashboard } from "@/lib/dashboard/shell/pending-dashboard";
import { PendingLanding } from "@/lib/dashboard/shell/pending-landing";
import { isRedirectOnlyPath } from "@/lib/dashboard/redirect-only-routes";
import { routeSkeleton } from "@dashboard/route-skeleton";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { isAuthenticated, isLoading, signOut } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const [ready, setReady] = useState(false);
  const signOutRef = useRef(signOut);
  useEffect(() => {
    signOutRef.current = signOut;
  }, [signOut]);

  useEffect(() => {
    if (!isLoading && !isAuthenticated) {
      // An agent's connect link: back to it after sign-in, so the app the
      // agent asked for is still asked for.
      parkReturn(
        window.location.pathname,
        new URLSearchParams(window.location.search),
      );
      router.replace("/auth/login");
    }
  }, [isLoading, isAuthenticated, router]);

  const initSession = useCallback(async () => {
    let sessionData: Record<string, unknown> | null = null;

    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await apiFetch("/v1/auth/session");
        if (res.status === 401) {
          signOutRef.current();
          return;
        }
        if (res.status === 409) {
          // Identity conflict (relink rejected) — not transient, don't retry.
          // Sign out; the login page re-derives and shows the reason on the
          // next attempt.
          signOutRef.current();
          return;
        }
        if (res.ok) {
          sessionData = await res.json();
          break;
        }
        if (res.status === 429) {
          // Rate limited: retrying inside the window only feeds the limiter.
          // Fall through with no session data — the dashboard renders anyway
          // (the same graceful arm as a deploy-time outage).
          break;
        }
      } catch {
        // network error — fall through to retry
      }
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      }
    }

    if (sessionData) {
      const sessionRedirect = getDashboardRedirect(sessionData, pathname);
      if (sessionRedirect) {
        router.replace(sessionRedirect);
        return;
      }
    }

    setReady(true);
  }, [router, pathname]);

  useEffect(() => {
    if (isAuthenticated) {
      initSession();
    }
  }, [isAuthenticated, initSession]);

  // Sign-in and the session check: the shell's skeleton around the page's
  // own, so a first load starts on the page's picture.
  if (isLoading || (isAuthenticated && !ready))
    return <PendingDashboard page={routeSkeleton(pathname)} />;

  if (!isAuthenticated) {
    return null;
  }

  // An old address only forwards: its page renders nothing and the server's
  // answer lands once this layout has mounted. Until it does, the landing
  // skeleton stays up (the same one as the wait above, so nothing moves),
  // instead of drawing the old page's scope around an empty panel. The page
  // mounts in the skeleton's panel, so its redirect goes through and an
  // error shows where the page would be.
  if (isRedirectOnlyPath(pathname)) {
    return <PendingLanding>{children}</PendingLanding>;
  }

  // Every page that renders draws the new shell: the organization's screens
  // (`/o/<orgId>/...`), the person's own profile (`/account`), and the few
  // others (the design gallery). The old shell is gone. No plan gate around
  // it: that reads the old API, and these screens call only `/v2`.
  return <ScreensShell>{children}</ScreensShell>;
}
