"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/providers/auth-provider";
import { parkReturn } from "@/lib/auth/post-auth-return";
import { ConnectFrame } from "./_components/connect-frame";
import { ApproveSkeleton } from "./approve/[vaultId]/[sessionId]/_components/approve-skeleton";
import { AuthorizeSkeleton } from "./authorize/[requestId]/_components/authorize-skeleton";
import { VaultConnectWait } from "./o/[orgId]/v/[vaultId]/connect/_components/vault-connect-wait";

const VAULT_CONNECT = /^\/o\/[^/]+\/v\/[^/]+\/connect\/?$/;

/**
 * The picture of the page at `pathname` while the sign-in is checked: the
 * page's own skeleton (the one its `loading.tsx` draws), in the page's own
 * frame, so a first load starts where the page will stand. Null for a
 * page with none of its own.
 */
const pagePicture = (pathname: string): React.ReactNode =>
  pathname.startsWith("/approve/") ? (
    <ApproveSkeleton />
  ) : pathname.startsWith("/authorize/") ? (
    <AuthorizeSkeleton />
  ) : VAULT_CONNECT.test(pathname) ? (
    <VaultConnectWait />
  ) : null;

/**
 * Minimal layout for the pages a link opens (approve, a chat app's
 * request to connect, an agent's connect link: `/v/<vault>`,
 * `/o/<org>/v/<vault>/connect`) and the app-connect
 * popup window. Requires authentication but renders no sidebar, header,
 * or navigation.
 */
export default function ConnectLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const { isAuthenticated, isLoading } = useAuth();
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    if (isLoading || isAuthenticated) return;
    // Back here after sign-in. An agent's connect link
    // (`/v/<vault>?add=gmail`) keeps its query, rebuilt from known parts,
    // so the connect opens and not the dashboard, and an approve link keeps
    // the request it names. Any other page parks its path only.
    parkReturn(pathname, new URLSearchParams(window.location.search));
    router.replace("/auth/login");
  }, [isLoading, isAuthenticated, router, pathname]);

  if (isLoading || !isAuthenticated) {
    const picture = pagePicture(pathname);
    if (picture) return <ConnectFrame>{picture}</ConnectFrame>;
    return (
      <div className="flex h-svh items-center justify-center bg-background">
        <div className="size-6 animate-spin rounded-full border-2 border-muted-foreground/20 border-t-muted-foreground/60" />
      </div>
    );
  }

  return <ConnectFrame>{children}</ConnectFrame>;
}
