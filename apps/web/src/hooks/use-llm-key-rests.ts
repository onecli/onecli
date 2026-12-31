"use client";

import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useQueryKeys } from "@/hooks/use-query-keys";
import {
  getLlmKeyRests,
  wakeLlmKey,
  type LlmKeyRest,
} from "@/lib/api/v2-llm-key-rests";

/** The longest a timer waits: setTimeout overflows past about 24.8 days. */
const MAX_WAIT_MS = 2 ** 31 - 1;

/**
 * Which of a vault's LLM keys rest now, by service id. Read only while
 * `enabled`, again every minute. A rest whose time passed drops out by
 * itself, at that time, with no read: no badge stays after a key wakes.
 * While the rests cannot be read, none is shown: an earlier answer may be
 * out of date (the key may have woken elsewhere).
 */
export const useLlmKeyRests = (vaultId: string, enabled = true) => {
  const queryKeys = useQueryKeys();
  const query = useQuery({
    queryKey: queryKeys.v2.services.llmKeyRests(vaultId),
    queryFn: () => getLlmKeyRests(vaultId),
    enabled,
    refetchInterval: 60_000,
  });
  const [now, setNow] = useState(() => Date.now());
  const data = query.isError ? undefined : query.data;
  const live = useMemo(() => {
    const byId = new Map<string, LlmKeyRest>();
    for (const rest of data ?? [])
      if (Date.parse(rest.until) > now) byId.set(rest.serviceId, rest);
    return byId;
  }, [data, now]);
  // Wake up when the first live rest ends, and drop it then. A new answer
  // whose rest already ended is dropped at once, the same way.
  useEffect(() => {
    const ends = [...live.values()].map((rest) => Date.parse(rest.until));
    if (ends.length === 0) return;
    const wait = Math.min(
      Math.max(Math.min(...ends) - Date.now(), 0) + 50,
      MAX_WAIT_MS,
    );
    const id = setTimeout(() => setNow(Date.now()), wait);
    return () => clearTimeout(id);
  }, [live]);
  return { ...query, rests: live };
};

/**
 * Wakes one key: the gateway tries it again on the next call. Refreshes
 * the vault's rests either way, since a wake not confirmed may still have
 * landed. A refusal shows where Wake now was pressed
 * (`serviceWriteProblem(error, "wake")`): no toast for it.
 */
export const useWakeLlmKey = (vaultId: string) => {
  const queryKeys = useQueryKeys();
  const queryClient = useQueryClient();
  return useMutation<void, Error, { serviceId: string; name: string }>({
    mutationFn: ({ serviceId }) => wakeLlmKey(vaultId, serviceId),
    onSuccess: (_, { name }) => {
      toast.success(`${name} is back in the order for the next call`);
    },
    onSettled: () =>
      queryClient.invalidateQueries({
        queryKey: queryKeys.v2.services.llmKeyRests(vaultId),
      }),
  });
};
