"use client";

import { useCallback } from "react";
import { useRouter } from "next/navigation";
import { useQueryClient } from "@tanstack/react-query";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { get as getMe } from "@/lib/api/me";
import {
  clearDefaultOrgCookie,
  pickDefaultOrg,
  readDefaultOrgCookie,
  writeDefaultOrgCookie,
} from "@/lib/auth/default-org-client";
import { orgHomePath } from "@/lib/navigation";

/** Where to go once the person is no longer in `orgId`. */
const nextHome = async (orgId: string): Promise<string> => {
  const me = await getMe();
  const next = pickDefaultOrg(
    me.organizations.filter((o) => o.id !== orgId),
    readDefaultOrgCookie(),
  );
  if (next) writeDefaultOrgCookie(next.id);
  else clearDefaultOrgCookie();
  return next ? orgHomePath(next.id) : "/create-org";
};

/**
 * Moves off an organization the person just deleted or left: to their next
 * one (the cookie's pick if still theirs, else their oldest), or to making
 * one when it was their last. If `/v2/me` cannot be read, the home page
 * picks instead.
 *
 * `/v2/me` is marked stale, not replaced, so the page being left keeps
 * drawing until the next one is ready. Replaced, it would redraw as "not
 * found" first. The next organization's `OrgGate` mounts with it and reads
 * it again, which also refreshes the shell's list of organizations.
 */
export const useOrgExit = () => {
  const router = useRouter();
  const queryClient = useQueryClient();
  const queryKeys = useQueryKeys();
  return useCallback(
    async (orgId: string): Promise<void> => {
      const target = await nextHome(orgId).catch(() => "/");
      await queryClient.invalidateQueries({
        queryKey: queryKeys.me(),
        refetchType: "none",
      });
      router.push(target);
    },
    [queryClient, queryKeys, router],
  );
};
