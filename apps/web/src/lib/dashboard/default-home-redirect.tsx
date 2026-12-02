"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { useMe } from "@/hooks/use-me";
import {
  pickDefaultOrg,
  readDefaultOrgCookie,
} from "@/lib/auth/default-org-client";
import { orgHomePath } from "@/lib/navigation";

export interface DefaultHomeRedirectProps {
  /** Where to go when the person belongs to no organization. */
  noOrg: string;
}

/**
 * Sends the visitor to their default org's home, picked from `GET /v2/me`
 * (the cookie's org while still theirs, else their oldest), or to `noOrg`.
 * A failed read goes to `noOrg` too: never a page stuck on a spinner.
 */
export const DefaultHomeRedirect = ({ noOrg }: DefaultHomeRedirectProps) => {
  const router = useRouter();
  const me = useMe();

  useEffect(() => {
    if (me.isPending) return;
    const org = me.data
      ? pickDefaultOrg(me.data.organizations, readDefaultOrgCookie())
      : null;
    router.replace(org ? orgHomePath(org.id) : noOrg);
  }, [me.isPending, me.data, noOrg, router]);

  return (
    <div
      className="flex flex-1 items-center justify-center p-6"
      role="status"
      aria-label="Opening your organization"
    >
      <Loader2 className="text-muted-foreground size-5 animate-spin" />
    </div>
  );
};
