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
import { useV2ApprovalsCount } from "@/hooks/use-v2-approvals";
import { screensOrgId } from "@/lib/navigation";
import { ScreensWaitingList } from "./screens-waiting-list";
import { waitingLabel } from "./screens-waiting-words";

/**
 * The top bar's bell: how many requests wait on the person in this
 * organization, with a badge when any do: the calls the gateway holds for
 * their answer (`GET /v2/approvals`). It opens a small list of them, each
 * with its answers and a way to all of it, and a link to the open vault's
 * Activity. Drawn on
 * the `/o/<orgId>` screens only.
 */
export const ScreensApprovalsBell = () => {
  const orgId = screensOrgId(usePathname());
  const held = useV2ApprovalsCount(orgId !== null);
  const [open, setOpen] = useState(false);
  if (orgId === null) return null;
  const count = held.data ?? 0;
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          className="touch-reach relative"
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
      {/* A tap outside dismisses the list, never an approval underneath.
          A phone in landscape or a tablet can be wider than the list. */}
      {open ? (
        <div
          data-slot="waiting-backdrop"
          aria-hidden="true"
          className="fixed inset-x-0 top-12 bottom-0 z-40 hidden bg-black/50 max-sm:block pointer-coarse:block"
        />
      ) : null}
      <PopoverContent
        align="end"
        // The same 8px on both sides of a phone, which it all but fills.
        collisionPadding={8}
        aria-label="Requests waiting on you"
        className="flex max-h-(--radix-popover-content-available-height) w-[min(24rem,calc(100vw-1rem))] flex-col p-0 sm:max-h-[min(33rem,var(--radix-popover-content-available-height))]"
      >
        {open ? <ScreensWaitingList orgId={orgId} /> : null}
      </PopoverContent>
    </Popover>
  );
};
