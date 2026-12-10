"use client";

import { useState } from "react";
import { usePathname } from "next/navigation";
import { Bell } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@onecli/ui/components/popover";
import { useWaitingAccessRequestCount } from "@/hooks/use-access-requests";
import { useV2ApprovalsCount } from "@/hooks/use-v2-approvals";
import { screensOrgId } from "@/lib/navigation";
import { ScreensWaitingList } from "./screens-waiting-list";
import { waitingLabel } from "./screens-waiting-words";

/**
 * The top bar's bell: how many requests wait on the person in this
 * organization, with a badge when any do. It counts two things together:
 * the calls the gateway holds for their answer (`GET /v2/approvals`) and
 * what agent sessions asked for (`accessRequests` of `GET /v2/counts`,
 * right past a page of the list). It opens a small list of them, each with Deny and its yes, and a link
 * to the open vault's Activity. Drawn on the `/o/<orgId>` screens only.
 */
export const ScreensApprovalsBell = () => {
  const orgId = screensOrgId(usePathname());
  const held = useV2ApprovalsCount(orgId !== null);
  const asked = useWaitingAccessRequestCount(orgId !== null);
  const [open, setOpen] = useState(false);
  if (orgId === null) return null;
  const count = (held.data ?? 0) + (asked.data ?? 0);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="relative"
          aria-label={waitingLabel(count)}
          title={waitingLabel(count)}
        >
          <Bell className="size-4" aria-hidden="true" />
          {count > 0 ? (
            <span
              data-slot="waiting-badge"
              aria-hidden="true"
              className="bg-ask absolute -top-0.5 -right-0.5 flex h-4 min-w-4 items-center justify-center rounded-none px-1 text-[10px] leading-none font-semibold text-black tabular-nums"
            >
              {count > 9 ? "9+" : count}
            </span>
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        aria-label="Requests waiting on you"
        className="w-[min(24rem,calc(100vw-1rem))] p-0"
      >
        {open ? <ScreensWaitingList orgId={orgId} /> : null}
      </PopoverContent>
    </Popover>
  );
};
