"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import { get as getMe } from "@/lib/api/me";
import {
  create as createOrg,
  remove as removeOrg,
  removeLogo as removeOrgLogo,
  rename as renameOrg,
  setLogo as setOrgLogo,
} from "@/lib/api/v2-org";
import {
  clearDefaultOrgCookie,
  pickDefaultOrg,
  readDefaultOrgCookie,
  writeDefaultOrgCookie,
} from "@/lib/auth/default-org-client";
import { orgHomePath, vaultPath } from "@/lib/navigation";

/**
 * The organization's own name, logo and deletion, through `/v2/org` (owner
 * only, checked by the API on the organization named here).
 */

/**
 * Makes an organization you own (`POST /v2/organizations`), makes it your
 * default, and answers where to go: its first vault's Agents tab, where the
 * first agent is made. Addressed by the ids the API returned, so the move
 * is one navigation (not the old `/w/` address, which looks the vault up
 * before it forwards). A refusal (the cap, a taken name) is the caller's to
 * show.
 */
export const useCreateOrg = () => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (name: string): Promise<{ redirectTo: string }> => {
      const made = await createOrg(name);
      writeDefaultOrgCookie(made.organization.id);
      return {
        redirectTo: vaultPath(made.organization.id, made.vaultId, "agents"),
      };
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: queryKeys.me() });
    },
  });
};

export const useRenameOrg = (orgId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (name: string) => renameOrg(orgId, name),
    onSuccess: async () => {
      toast.success("Organization renamed");
      await queryClient.invalidateQueries({ queryKey: queryKeys.me() });
    },
  });
};

/**
 * The organization's logo (`PUT /v2/org/logo`, owner only). Its URL lives
 * in `/v2/me`, so a new one shows in the switcher once that read is fresh.
 * A refusal (the format, the size) is the caller's to show.
 */
export const useSetOrgLogo = (orgId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (file: File) => setOrgLogo(orgId, file),
    onSuccess: async () => {
      toast.success("Logo updated");
      await queryClient.invalidateQueries({ queryKey: queryKeys.me() });
    },
  });
};

/** Back to the initials (`DELETE /v2/org/logo`, owner only). */
export const useRemoveOrgLogo = (orgId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => removeOrgLogo(orgId),
    onSuccess: async () => {
      toast.success("Logo removed");
      await queryClient.invalidateQueries({ queryKey: queryKeys.me() });
    },
  });
};

/**
 * Answers with where to go next: the person's next organization (the
 * cookie's pick if still theirs, else their oldest), or making one. Read
 * from `/v2/me` after the delete, so the deleted org is no longer listed.
 */
export const useDeleteOrg = (orgId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (): Promise<{ redirectTo: string }> => {
      await removeOrg(orgId);
      const me = await getMe();
      const next = pickDefaultOrg(
        me.organizations.filter((o) => o.id !== orgId),
        readDefaultOrgCookie(),
      );
      if (next) writeDefaultOrgCookie(next.id);
      else clearDefaultOrgCookie();
      queryClient.setQueryData(queryKeys.me(), me);
      return { redirectTo: next ? orgHomePath(next.id) : "/create-org" };
    },
  });
};
