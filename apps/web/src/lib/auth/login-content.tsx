"use client";

import dynamic from "next/dynamic";
import {
  OnpremLoginContent,
  type OnpremLoginContentProps,
} from "@/lib/auth/login-content-onprem";

/**
 * The build's own login, loaded lazily so its graph stays out of the shared
 * client bundle where the local sign-in runs; the full-page spinner matches
 * the login page's own loading state.
 */
const BuildLoginContent = dynamic(
  () => import("@private/sign-in").then((m) => m.HostedLoginContent),
  {
    ssr: false,
    loading: () => (
      <div className="flex h-svh items-center justify-center">
        <div className="text-brand h-8 w-8 animate-spin rounded-full border-2 border-current border-t-transparent" />
      </div>
    ),
  },
);

/**
 * The login page by the server's `localSignIn` answer: the local
 * email/password form, or the build's own login as a lazy chunk (which has
 * no use for the server-resolved props).
 */
export const LoginContent = ({
  localSignIn,
  ...props
}: OnpremLoginContentProps & { localSignIn: boolean }) =>
  localSignIn ? <OnpremLoginContent {...props} /> : <BuildLoginContent />;
