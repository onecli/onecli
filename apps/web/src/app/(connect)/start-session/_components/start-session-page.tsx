"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { CircleCheck, CircleX } from "lucide-react";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useMe } from "@/hooks/use-me";
import {
  refusalText,
  type AgentSessionRequest,
} from "@/lib/api/v2-agent-session-requests";
import { START_SESSION_PATH } from "@/lib/navigation";
import { replaceUrl } from "@/lib/shallow-url";
import { CodeForm } from "./code-form";
import { DecideForm, type RequestDecision } from "./decide-form";
import { StepMarker } from "./step-marker";
import { codeFromLink } from "./user-code";
import { givenCount } from "./start-session-words";

const STEPS = ["Code", "Session", "Done"] as const;
const STEP_INDEX = { code: 0, decide: 1, done: 2 } as const;

type Step =
  | { at: "code" }
  | { at: "decide"; request: AgentSessionRequest; userCode: string }
  | { at: "done"; decision: RequestDecision };

const DESCRIPTION: Record<Step["at"], string> = {
  code: "Type the code your agent is showing.",
  decide:
    "Check that this is your agent, then choose what its session may use.",
  done: "You can close this page.",
};

/**
 * `/start-session`: an agent with no token asked for a session and showed
 * its person a code. The signed-in person types the code, picks the vault,
 * the services and when the session ends, and approves or denies. No token
 * is ever on this page: the agent collects its own.
 *
 * A code the link carried (`?code=`) fills the field, then leaves the
 * address bar, so it is not kept in the browser's history.
 */
export const StartSessionPage = () => {
  const me = useMe();
  const params = useSearchParams();
  // Read once: the address is cleaned right after, and the field keeps it.
  const [linkCode] = useState(() => codeFromLink(params.get("code")));
  const carriesCode = params.has("code");
  useEffect(() => {
    if (carriesCode) replaceUrl(START_SESSION_PATH);
  }, [carriesCode]);

  const [step, setStep] = useState<Step>({ at: "code" });
  const [pickedOrganization, setPickedOrganization] = useState<string | null>(
    null,
  );
  // The one picked here, else the one the sign-in names, else the first.
  // The sign-in names none when the address names no organization.
  const organizationId =
    pickedOrganization ??
    me.data?.activeOrganizationId ??
    me.data?.organizations[0]?.id ??
    null;

  return (
    <main className="flex w-full max-w-lg flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight text-balance">
          Start an agent session
        </h1>
        <p className="text-sm text-muted-foreground">{DESCRIPTION[step.at]}</p>
      </header>
      <StepMarker steps={STEPS} current={STEP_INDEX[step.at]} />
      <section className="min-w-0 rounded-lg border bg-card p-5 text-sm shadow-xs">
        {me.isPending ? (
          <div aria-busy="true" className="flex flex-col gap-2">
            <span className="sr-only">Loading</span>
            <Skeleton className="h-4 w-12" aria-hidden="true" />
            <Skeleton className="h-11 w-full" aria-hidden="true" />
          </div>
        ) : me.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {refusalText(me.error)}
          </p>
        ) : organizationId === null ? (
          <p role="alert" className="text-sm text-destructive">
            Join an organization first. An agent session runs on a vault in one.
          </p>
        ) : step.at === "code" ? (
          <CodeForm
            organizationId={organizationId}
            initialCode={linkCode}
            onFound={(request, userCode) =>
              setStep({ at: "decide", request, userCode })
            }
          />
        ) : step.at === "decide" ? (
          <DecideForm
            request={step.request}
            userCode={step.userCode}
            organizations={me.data.organizations}
            organizationId={organizationId}
            onOrganizationChange={setPickedOrganization}
            onDecided={(decision) => setStep({ at: "done", decision })}
          />
        ) : step.decision.kind === "approved" ? (
          <p role="status" className="flex items-start gap-2">
            <CircleCheck
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-primary"
            />
            <span className="min-w-0 break-words">
              Approved. The agent session starts when the agent picks it up, on{" "}
              <span className="font-medium">{step.decision.vaultName}</span>{" "}
              with{" "}
              {givenCount(
                step.decision.serviceCount,
                step.decision.sourceCount,
              )}
              .
            </span>
          </p>
        ) : (
          <p role="status" className="flex items-start gap-2">
            <CircleX
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
            />
            <span>Denied. No session was started.</span>
          </p>
        )}
      </section>
    </main>
  );
};
