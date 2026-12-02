"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { useMe } from "@/hooks/use-me";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  pickDefaultOrg,
  readDefaultOrgCookie,
} from "@/lib/auth/default-org-client";
import { orgHomePath } from "@/lib/navigation";
import { ScreenError } from "@/lib/screens/screen-error";

export interface DefaultHomeRedirectProps {
  /** Where to go when the person belongs to no organization. */
  noOrg: string;
}

/**
 * Sends the visitor to their default org's home, picked from `GET /v2/me`
 * (the cookie's org while still theirs, else their oldest), or to `noOrg`
 * when `/v2/me` lists none. A failed read is not "no organization": it
 * shows a retry in place, so an existing member is never sent to make a
 * second one.
 */
export const DefaultHomeRedirect = ({ noOrg }: DefaultHomeRedirectProps) => {
  const router = useRouter();
  const me = useMe();

  useEffect(() => {
    if (!me.data) return;
    const org = pickDefaultOrg(me.data.organizations, readDefaultOrgCookie());
    router.replace(org ? orgHomePath(org.id) : noOrg);
  }, [me.data, noOrg, router]);

  if (!me.isPending && !me.data) {
    return (
      <div className="flex flex-1 items-center justify-center p-6">
        <div className="w-full max-w-md">
          <ScreenError
            title="Could not load your organizations"
            requestId={
              me.error instanceof V2ApiError ? me.error.requestId : null
            }
            onRetry={() => void me.refetch()}
            retrying={me.isFetching}
          />
        </div>
      </div>
    );
  }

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
