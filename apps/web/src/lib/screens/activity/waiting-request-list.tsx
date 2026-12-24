"use client";

import { useState } from "react";
import { cn } from "@onecli/ui/lib/utils";
import { keepPlaces, useStillRows } from "@/hooks/use-still-rows";
import type { V2Approval } from "@/lib/api/v2-approvals";

export interface WaitingRequestListProps {
  approvals: V2Approval[];
  /** Which list this is: its filters. Another one is drawn as it is. */
  list: string;
  className?: string;
  /** Draws one row. `over`: it no longer waits, and only keeps its place. */
  children: (approval: V2Approval, over: boolean) => React.ReactNode;
}

/**
 * The rows of requests waiting on the person, in the waiting box and the
 * bell. The list changes by itself as agents ask and others answer. So
 * while the pointer is on it every row keeps its place, and new ones come
 * last: Approve never turns into another request's Approve under the
 * pointer.
 */
export const WaitingRequestList = ({
  approvals,
  list,
  className,
  children,
}: WaitingRequestListProps) => {
  const [pointedAt, setPointedAt] = useState(false);
  const rows = useStillRows(approvals, {
    list,
    still: pointedAt,
    keep: keepPlaces,
  });
  return (
    <ul
      className={cn("divide-border-soft divide-y", className)}
      onPointerEnter={() => setPointedAt(true)}
      onPointerLeave={() => setPointedAt(false)}
    >
      {rows.map((approval) =>
        children(approval, !approvals.includes(approval)),
      )}
    </ul>
  );
};
