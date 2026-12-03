"use client";

import { useQuery } from "@tanstack/react-query";
import { instance } from "@/lib/api";
import { useQueryKeys } from "@/hooks/use-query-keys";
import type { InstanceInfo } from "@/lib/api/types";

/**
 * Runtime instance metadata (edition, whether this deployment has the
 * private features, version).
 *
 * The browser's ONLY correct source for that answer: the API build decides
 * it, and a prebuilt image learns it from the API at runtime.
 * Deployment-global and near-immutable per process, hence the infinite stale
 * time.
 *
 * Returns `null` while loading. Callers must treat that as "not locked yet",
 * never as locked, so nobody is falsely gated (the same
 * null contract as the org usage read).
 */
export const useInstance = (): InstanceInfo | null => {
  const queryKeys = useQueryKeys();
  const { data } = useQuery({
    queryKey: queryKeys.instance.all(),
    queryFn: instance.get,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  return data ?? null;
};
