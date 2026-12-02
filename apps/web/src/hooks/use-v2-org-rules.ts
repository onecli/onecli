"use client";

import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import {
  create,
  list,
  orgRuleKeys,
  remove,
  ruleVaults,
  update,
  type OrgRule,
  type OrgRuleCreate,
  type OrgRuleUpdate,
} from "@/lib/api/v2-org-rules";
import { retryUnlessRefused } from "@/lib/screens/refusals";
import { useQueryKeys } from "@/hooks/use-query-keys";

type OrgRuleKeys = ReturnType<typeof orgRuleKeys>;

/** This module's keys, in the organization of the page being drawn. */
const useOrgRuleKeys = (): OrgRuleKeys => orgRuleKeys(useQueryKeys());

/** The organization's rules (`GET /v2/org/rules`), first read first. */
export const useOrgRules = () => {
  const keys = useOrgRuleKeys();
  return useQuery({
    queryKey: keys.list(),
    queryFn: list,
    retry: retryUnlessRefused,
  });
};

/** The vaults a rule may name: never the person's personal vault. */
export const useRuleVaults = () => {
  const keys = useOrgRuleKeys();
  return useQuery({
    queryKey: keys.ruleVaults(),
    queryFn: ruleVaults,
    retry: retryUnlessRefused,
  });
};

/** The API flushes the organization from the gateway after every rule
 *  write, so only the list is asked for again here. */
const afterRuleWrite = (queryClient: QueryClient, keys: OrgRuleKeys) =>
  queryClient.invalidateQueries({ queryKey: keys.root() });

/**
 * The writes show a refusal where they were made (the dialog the person
 * is looking at), so none of them toasts an error.
 */
export const useCreateOrgRule = () => {
  const keys = useOrgRuleKeys();
  const queryClient = useQueryClient();
  return useMutation<
    OrgRule,
    Error,
    { body: OrgRuleCreate; idempotencyKey: string }
  >({
    mutationFn: ({ body, idempotencyKey }) => create(body, idempotencyKey),
    onSuccess: async () => {
      toast.success("Rule created");
      await afterRuleWrite(queryClient, keys);
    },
  });
};

/** An edit, and the on/off switch (`enabled` alone). */
export const useUpdateOrgRule = () => {
  const keys = useOrgRuleKeys();
  const queryClient = useQueryClient();
  return useMutation<OrgRule, Error, { id: string; body: OrgRuleUpdate }>({
    mutationFn: ({ id, body }) => update(id, body),
    onSuccess: async (rule, { body }) => {
      toast.success(
        Object.keys(body).length === 1 && body.enabled !== undefined
          ? rule.enabled
            ? "Rule switched on"
            : "Rule switched off"
          : "Rule saved",
      );
      await afterRuleWrite(queryClient, keys);
    },
  });
};

export const useDeleteOrgRule = () => {
  const keys = useOrgRuleKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, string>({
    mutationFn: (id) => remove(id),
    onSuccess: async () => {
      toast.success("Rule deleted");
      await afterRuleWrite(queryClient, keys);
    },
  });
};
