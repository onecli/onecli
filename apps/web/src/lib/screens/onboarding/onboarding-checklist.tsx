"use client";

import Link from "next/link";
import { Check, LoaderCircle, Plus } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import type { ActivityRow } from "@/lib/api/v2-activity";
import { screenPath, vaultPath } from "@/lib/navigation";

export interface OnboardingChecklistProps {
  orgId: string;
  vaultId: string;
  /** The agent's sign-in is there. Null until the first check answers, so
   *  the page never asks to approve a sign-in that is already done. */
  signedIn: boolean | null;
  agentName: string | null;
  call: ActivityRow | null;
  timedOut: boolean;
  isError: boolean;
  /** Opens the add-item dialog: the step after the test call. */
  onAddApp: () => void;
}

/** A link that leaves the first-run page: only shown once the page has
 *  nothing left to watch. */
const LEAVING_LINK =
  "focus-visible:ring-ring rounded-sm underline underline-offset-4 outline-none focus-visible:ring-2";

export const OnboardingChecklist = ({
  orgId,
  vaultId,
  signedIn,
  agentName,
  call,
  timedOut,
  isError,
  onAddApp,
}: OnboardingChecklistProps) => {
  // A waiting step says something only while it is the one being worked on.
  const steps = [
    {
      title: "Signed in from your terminal",
      done: signedIn === true,
      detail:
        signedIn === false ? "Approve the link your agent shows you." : null,
      doneDetail: null,
    },
    {
      title: "Agent connected",
      done: agentName !== null,
      detail: "Waiting for your agent to connect.",
      doneDetail: agentName,
    },
    {
      title: "First call made",
      done: call !== null,
      detail: "Waiting for its first call through OneCLI.",
      doneDetail: null,
    },
  ];
  const current = steps.findIndex((step) => !step.done);
  const complete = signedIn === true && agentName !== null && call !== null;
  return (
    <section
      aria-label="Connection progress"
      aria-live="polite"
      aria-atomic="true"
      className="flex flex-col gap-3"
    >
      <ol className="divide-y rounded-none border">
        {steps.map((step, index) => {
          const detail = step.done
            ? step.doneDetail
            : index === current
              ? step.detail
              : null;
          return (
            <li key={step.title} className="flex items-start gap-3 px-4 py-3">
              <span
                aria-hidden="true"
                className="flex size-5 shrink-0 items-center justify-center"
              >
                {step.done ? (
                  <Check className="text-brand-ink size-4" />
                ) : index === current && !timedOut ? (
                  <LoaderCircle className="text-brand-ink size-4 animate-spin motion-reduce:animate-none" />
                ) : (
                  <span className="text-muted-foreground flex size-5 items-center justify-center rounded-md border text-[11px] tabular-nums">
                    {index + 1}
                  </span>
                )}
              </span>
              <div className="min-w-0">
                <p className="text-sm font-medium">
                  {step.title}
                  <span className="sr-only">
                    :{" "}
                    {step.done ? "Complete" : timedOut ? "Not yet" : "Waiting"}
                  </span>
                </p>
                {detail ? (
                  <p className="text-muted-foreground mt-0.5 text-xs break-words">
                    {detail}
                  </p>
                ) : null}
              </div>
            </li>
          );
        })}
      </ol>
      {complete && call ? (
        <div className="bg-brand-wash rounded-none px-4 py-3">
          <p className="font-medium">
            OneCLI added a key your agent did not have.
          </p>
          <p className="mt-1 font-mono text-xs break-all">
            <span className="sr-only">First call: </span>
            {call.method} {call.host}
            {call.path} · {call.status}
          </p>
          <p className="mt-3 text-sm">
            That was a test key. Next, add an app your agent can really use.
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-2">
            <Button size="sm" onClick={onAddApp}>
              <Plus />
              Add your first app
            </Button>
            <Link
              href={vaultPath(orgId, vaultId, "activity")}
              className={cn(LEAVING_LINK, "text-xs")}
            >
              See the call in Activity
            </Link>
          </div>
        </div>
      ) : timedOut ? (
        <div className="text-muted-foreground flex flex-col gap-2 text-xs">
          <p>
            We stopped checking after 10 minutes. The prompt still works: reload
            this page to check again.
          </p>
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <Link
              className={LEAVING_LINK}
              href={screenPath(orgId, "settings/api-keys")}
            >
              Open Keys
            </Link>
            <Link
              className={LEAVING_LINK}
              href={vaultPath(orgId, vaultId, "activity")}
            >
              Check vault activity
            </Link>
          </p>
        </div>
      ) : isError ? (
        <p role="status" className="text-muted-foreground text-xs">
          Could not check just now. Still trying.
        </p>
      ) : null}
    </section>
  );
};
