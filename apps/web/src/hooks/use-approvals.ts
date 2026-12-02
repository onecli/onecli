"use client";

import { useEffect, useMemo, useState } from "react";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { usePathname } from "next/navigation";
import { toast } from "sonner";
import {
  alwaysAllow,
  decide,
  listPending,
  type ApprovalDecisionInput,
  type PendingApproval,
} from "@/lib/api/approvals";
import { ApiError } from "@/lib/api/client";
import { useQueryKeys } from "@/hooks/use-query-keys";
import type { QueryKeys } from "@/lib/api/keys";
import { useInvalidateGrants } from "@/hooks/use-grants";
import { hasWorkspaceContext } from "@/lib/navigation";

/**
 * How far this browser's clock reads ahead of the gateway's, at most: every
 * approval is seen after the gateway created it, so the smallest `now -
 * createdAt` observed bounds the offset (exact up to the network delay).
 * Deadlines are the gateway's, so a skewed browser clock must never decide
 * when a card leaves. Infinity until an approval has been seen.
 */
let clockLag = Infinity;

const noteArrivals = (list: PendingApproval[]): PendingApproval[] => {
  const now = Date.now();
  for (const a of list) {
    const lag = now - Date.parse(a.createdAt);
    if (lag < clockLag) clockLag = lag;
  }
  return list;
};

/**
 * Live list of pending approvals for the active workspace.
 *
 * The gateway long-polls `GET /v1/approvals/pending` (holds ~30s while idle),
 * so this is effectively a long-poll driven by React Query: a small
 * `refetchInterval` re-issues the request shortly after each one settles, and
 * React Query dedupes concurrent fetches so the held request is never doubled.
 * Net result — idle pages hold one ~30s connection; while approvals are pending
 * the gateway returns immediately and we poll ~1s (snappy add/remove). Only runs
 * where a workspace context exists (workspace pages in URL-scoped editions; every
 * dashboard page in single-workspace editions) and pauses in background tabs.
 */
export const usePendingApprovals = () => {
  const queryKeys = useQueryKeys();
  const pathname = usePathname();
  // An approval past its deadline is already auto-denied at the gateway, but
  // the refetch that drops it can sit in the gateway's ~30s idle long-poll.
  // Drop it locally the moment it expires (every surface then settles it as
  // "expired"), re-rendering exactly at the next deadline.
  const [now, setNow] = useState(() => Date.now());
  const query = useQuery({
    queryKey: queryKeys.approvals.list(),
    queryFn: ({ signal }) =>
      listPending({
        signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
      }).then(noteArrivals),
    enabled: hasWorkspaceContext(pathname),
    // When the list is empty the gateway holds the request ~30s and returns the
    // instant a new approval appears — a true long-poll, so poll fast (1s). But
    // while approvals are already pending the endpoint returns immediately, so
    // back off to 5s to avoid ~1 req/s busy-polling. Own actions stay instant
    // via optimistic updates; external changes reflect within ≤5s. An erroring
    // poll (gateway down — a normal state on a self-hosted box) backs off to
    // 30s: `initialData` keeps `data` defined through errors, so without the
    // status check a dead gateway would be hammered on the 1s branch forever.
    refetchInterval: (query) =>
      query.state.status === "error"
        ? 30_000
        : query.state.data?.length
          ? 5_000
          : 1_000,
    refetchIntervalInBackground: false,
    staleTime: 0,
    // Seed with an empty list so the popover shows its empty state instantly
    // instead of a skeleton during the gateway's ~30s idle long-poll hold.
    initialData: [],
  });

  const all = query.data;
  // Each deadline moved onto this browser's clock (see `clockLag`); an
  // unknown or unparsable one leaves the request to the poll. Stable across
  // renders while nothing expires, so consumers keyed on the list (effects,
  // memos) don't churn every render.
  const live = useMemo(
    () => all.filter((a) => !(Date.parse(a.expiresAt) + clockLag <= now)),
    [all, now],
  );
  const nextDeadline = Math.min(
    ...live
      .map((a) => Date.parse(a.expiresAt) + clockLag)
      .filter(Number.isFinite),
  );
  const { refetch } = query;
  useEffect(() => {
    if (!Number.isFinite(nextDeadline)) return;
    const t = setTimeout(
      () => {
        setNow(Date.now());
        // Ask the gateway too, so the list catches up with its auto-deny.
        void refetch();
      },
      Math.max(0, nextDeadline - Date.now()) + 50,
    );
    return () => clearTimeout(t);
  }, [nextDeadline, refetch]);

  return live.length === all.length ? query : { ...query, data: live };
};

/**
 * Decide held requests: every card's Allow once / Deny, over one request or
 * a group. Exactly the ids passed (the ones the reviewer saw at click time)
 * are decided, each through the ordinary
 * per-approval decision endpoint, in parallel, so every decision is still
 * fenced and attributed on its own. All leave the list optimistically; the
 * ones that fail come back (and are returned as `failed`), with one toast
 * for the whole click.
 */
export const useDecideApprovals = () => {
  const queryKeys = useQueryKeys();
  const qc = useQueryClient();

  return useMutation({
    mutationFn: async ({
      ids,
      decision,
    }: {
      ids: string[];
      decision: ApprovalDecisionInput;
    }) => {
      const outcomes = await Promise.all(
        ids.map((id) =>
          decide(id, decision).then(
            (outcome) => ({ id, outcome }),
            () => ({ id, outcome: "failed" as const }),
          ),
        ),
      );
      return {
        failed: outcomes.filter((o) => o.outcome === "failed").map((o) => o.id),
        stale: outcomes.filter((o) => o.outcome === "already_settled").length,
      };
    },
    onMutate: ({ ids }) => settleOptimistically(qc, queryKeys, ids),
    onSuccess: ({ failed, stale }, { ids, decision }, ctx) => {
      if (failed.length > 0) {
        restorePending(qc, queryKeys, failed, ctx?.previous);
        toast.error(
          `${failed.length} of ${ids.length} couldn't be submitted. Try again.`,
        );
        return;
      }
      const delivered = ids.length - stale;
      if (delivered === 0) {
        toast.info(
          ids.length === 1
            ? "This request was already settled"
            : "These requests were already settled",
        );
        return;
      }
      const verb = decision === "approve" ? "approved" : "denied";
      toast.success(
        delivered === 1 ? `Request ${verb}` : `${delivered} requests ${verb}`,
      );
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: queryKeys.approvals.all() });
    },
  });
};

/**
 * "Always allow": approve these held requests and move each one's tool from
 * "needs approval" to "allowed" in the agent's grant. Optimistic like a
 * decision; a refusal (not offered for these, or not an admin) brings them
 * back with the server's words.
 */
export const useAlwaysAllow = () => {
  const queryKeys = useQueryKeys();
  const qc = useQueryClient();
  const invalidateGrants = useInvalidateGrants();

  return useMutation({
    mutationFn: ({ ids }: { ids: string[] }) => alwaysAllow(ids),
    onMutate: ({ ids }) => settleOptimistically(qc, queryKeys, ids),
    onError: (err, { ids }, ctx) => {
      restorePending(qc, queryKeys, ids, ctx?.previous);
      toast.error(
        err instanceof ApiError && err.message
          ? err.message
          : "Couldn't always allow this. Try again.",
      );
    },
    onSuccess: ({ decided, failed }, _vars, ctx) => {
      if (failed.length > 0)
        restorePending(qc, queryKeys, failed, ctx?.previous);
      if (decided.length === 0) {
        toast.info(
          failed.length > 0
            ? "Allowed from now on, but these couldn't be released. Try again."
            : "This request was already settled",
        );
        return;
      }
      toast.success("Allowed. It won't ask again for this.");
    },
    onSettled: () => {
      qc.invalidateQueries({ queryKey: queryKeys.approvals.all() });
      // The agent's grant changed: its permission views re-read. The API
      // flushes the gateway's rules after the grant commits.
      invalidateGrants();
    },
  });
};

/** A decision's optimistic half: drop the ids from the pending list.
 *  Returns the list as it was, to restore from. */
const settleOptimistically = async (
  qc: QueryClient,
  queryKeys: QueryKeys,
  ids: string[],
) => {
  await qc.cancelQueries({ queryKey: queryKeys.approvals.all() });
  const previous = qc.getQueryData<PendingApproval[]>(
    queryKeys.approvals.list(),
  );
  const gone = new Set(ids);
  qc.setQueryData<PendingApproval[]>(queryKeys.approvals.list(), (old) =>
    old?.filter((a) => !gone.has(a.id)),
  );
  return { previous };
};

/** Put back the ids whose decision did not go through. Never twice: a poll may have brought one back already. */
const restorePending = (
  qc: QueryClient,
  queryKeys: QueryKeys,
  ids: string[],
  previous: PendingApproval[] | undefined,
) => {
  const back = new Set(ids);
  qc.setQueryData<PendingApproval[]>(queryKeys.approvals.list(), (old = []) => {
    const present = new Set(old.map((a) => a.id));
    const missing = (previous ?? []).filter(
      (a) => back.has(a.id) && !present.has(a.id),
    );
    return [...old, ...missing];
  });
};
