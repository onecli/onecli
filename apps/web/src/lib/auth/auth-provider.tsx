"use client";

import type { ReactNode } from "react";
import dynamic from "next/dynamic";
import { OnpremAuthProvider } from "@/lib/auth/auth-provider-onprem";
import { AuthProviderFallback } from "@/lib/auth/auth-provider-fallback";

/**
 * The build's own sign-in, loaded lazily so its graph stays out of the shared
 * client bundle where the local sign-in runs; while it loads, the
 * page's own waiting look shows (`AuthProviderFallback`), the same one the
 * dashboard or the login page shows until auth resolves anyway.
 */
const BuildAuthProvider = dynamic(
  () => import("@private/sign-in").then((m) => m.HostedAuthProvider),
  { ssr: false, loading: AuthProviderFallback },
);

/**
 * Picks the auth provider by the server's `localSignIn` answer (passed down
 * by the root layout): the local sign-in reads its session cookie, otherwise
 * the build's own sign-in loads as a lazy chunk.
 */
export const AuthProviderImpl = ({
  children,
  localSignIn,
}: {
  children: ReactNode;
  localSignIn: boolean;
}) =>
  localSignIn ? (
    <OnpremAuthProvider>{children}</OnpremAuthProvider>
  ) : (
    <BuildAuthProvider>{children}</BuildAuthProvider>
  );
