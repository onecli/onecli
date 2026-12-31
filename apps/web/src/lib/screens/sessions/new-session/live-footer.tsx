"use client";

import Link from "next/link";
import { Check } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { cn } from "@onecli/ui/lib/utils";
import { sessionPath } from "@/lib/navigation";
import type { LiveWatch } from "./use-live-watch";

export interface LiveFooterProps {
  orgId: string;
  vaultId: string;
  watch: LiveWatch;
  /** While nothing is there: "Waiting for Claude Code to start…". */
  waiting: string;
  /** Once it is there: "Claude Code is connected. Waiting for its first
   *  call…". */
  connected: string;
  /** A service by its word, for "OneCLI added the GitHub credentials." */
  nameOf: (serviceId: string) => string | null;
  onDone: () => void;
}

/**
 * The foot of a last step: how the agent is doing, followed live, then
 * View session once it works, and Done. The words are read out as they
 * change.
 */
export const LiveFooter = ({
  orgId,
  vaultId,
  watch,
  waiting,
  connected,
  nameOf,
  onDone,
}: LiveFooterProps) => {
  const { phase, sessionId, serviceId } = watch;
  const works = phase === "works";
  const service = serviceId ? nameOf(serviceId) : null;
  return (
    // On a phone the words come first, over the buttons.
    <DialogFooter className="items-center gap-3 max-sm:flex-col sm:justify-between">
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="flex min-w-0 items-center gap-2.5 text-[13px] max-sm:self-start"
      >
        {works ? (
          <Check
            aria-hidden="true"
            className="text-brand-ink size-4 shrink-0"
          />
        ) : (
          <span aria-hidden="true" className="relative flex size-2 shrink-0">
            {phase === "resting" ? null : (
              <span
                className={cn(
                  "absolute inline-flex size-full animate-ping rounded-full opacity-60",
                  phase === "connected" ? "bg-brand" : "bg-input",
                )}
              />
            )}
            <span
              className={cn(
                "relative inline-flex size-2 rounded-full",
                phase === "connected" ? "bg-brand" : "bg-input",
              )}
            />
          </span>
        )}
        <span
          className={cn(
            "min-w-0",
            (phase === "waiting" || phase === "resting") &&
              "text-muted-foreground",
          )}
        >
          {works ? (
            <>
              <span className="font-semibold">It works.</span> OneCLI added the{" "}
              {service ? `${service} credentials` : "credentials"}.
            </>
          ) : phase === "connected" ? (
            connected
          ) : phase === "waiting" ? (
            waiting
          ) : (
            "Not connected yet"
          )}
        </span>
      </p>
      <div className="flex shrink-0 gap-2 max-sm:w-full max-sm:flex-col-reverse">
        {works && sessionId ? (
          <Button asChild variant="outline">
            <Link
              href={sessionPath(orgId, vaultId, sessionId)}
              onClick={onDone}
            >
              View session
            </Link>
          </Button>
        ) : null}
        <Button type="button" onClick={onDone}>
          Done
        </Button>
      </div>
    </DialogFooter>
  );
};
