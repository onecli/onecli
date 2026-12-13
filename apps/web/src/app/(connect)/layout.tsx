"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useAuth } from "@/providers/auth-provider";
import { parkReturn } from "@/lib/auth/post-auth-return";

/**
 * Minimal layout for the app-connect popup window.
 * Requires authentication but renders no sidebar, header, or navigation.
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
    if (!isLoading && !isAuthenticated) {
      // Back here after sign-in: the path only, never the query.
      parkReturn(pathname);
      router.replace("/auth/login");
    }
  }, [isLoading, isAuthenticated, router, pathname]);

  if (isLoading || !isAuthenticated) {
    return (
      <div className="flex h-svh items-center justify-center bg-background">
        <div className="size-6 animate-spin rounded-full border-2 border-muted-foreground/20 border-t-muted-foreground/60" />
      </div>
    );
  }

  return (
    <div className="flex min-h-svh items-center justify-center bg-muted/20 p-6">
      {children}
    </div>
  );
}
