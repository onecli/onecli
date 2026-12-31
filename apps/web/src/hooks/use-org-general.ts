"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useOrgExit } from "@/hooks/use-org-exit";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  create as createOrg,
  remove as removeOrg,
  removeLogo as removeOrgLogo,
  rename as renameOrg,
  setLogo as setOrgLogo,
} from "@/lib/api/v2-org";
import { writeDefaultOrgCookie } from "@/lib/auth/default-org-client";
import { vaultPath } from "@/lib/navigation";

/**
 * The organization's own name, logo and deletion, through `/v2/org` (owner
 * only, checked by the API on the organization named here).
 */

/**
 * Makes an organization you own (`POST /v2/organizations`), makes it your
 * default, and answers where to go: its first vault's Agent sessions, where
 * the first session is started. Addressed by the ids the API returned, so
 * the move is one navigation. A refusal (the cap, a taken name) is the caller's to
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
        redirectTo: vaultPath(made.organization.id, made.vaultId, "sessions"),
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
 * Deletes the organization, then moves to the person's next one
 * (`useOrgExit`). Pending until the move starts; a refusal is the caller's
 * to show.
 */
export const useDeleteOrg = (orgId: string) => {
  const exit = useOrgExit();
  return useMutation({
    mutationFn: () => removeOrg(orgId),
    onSuccess: () => exit(orgId),
  });
};
