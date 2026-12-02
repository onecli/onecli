"use client";

import { useState } from "react";
import { CircleCheck, CircleX } from "lucide-react";
import { useMe } from "@/hooks/use-me";
import { refusalText, type AgentSignup } from "@/lib/api/v2-agent-signups";
import { CodeForm } from "./code-form";
import { DecideForm, type SignupDecision } from "./decide-form";
import { StepMarker } from "./step-marker";

const STEPS = ["Code", "Vault", "Done"] as const;
const STEP_INDEX = { code: 0, decide: 1, done: 2 } as const;

type Step =
  | { at: "code" }
  | { at: "decide"; signup: AgentSignup; userCode: string }
  | { at: "done"; decision: SignupDecision; agentName: string | null };

const DESCRIPTION: Record<Step["at"], string> = {
  code: "Type the code your agent is showing.",
  decide: "Check that this is your agent, then pick where it connects.",
  done: "You can close this page.",
};

/**
 * `/connect-agent`: a signed-in person types the code an agent showed
 * them, picks a vault and approves or denies. The plain version: the
 * layout and words are kept simple on purpose.
 */
export const ConnectAgentPage = () => {
  const me = useMe();
  const [step, setStep] = useState<Step>({ at: "code" });
  const [pickedOrganization, setPickedOrganization] = useState<string | null>(
    null,
  );
  // The one picked here, else the one the session names, else the first.
  // The session names none when the address names no organization.
  const organizationId =
    pickedOrganization ??
    me.data?.activeOrganizationId ??
    me.data?.organizations[0]?.id ??
    null;

  return (
    <main className="flex w-full max-w-lg flex-col gap-6">
      <header className="flex flex-col gap-1">
        <h1 className="text-2xl font-semibold tracking-tight text-balance">
          Connect an agent
        </h1>
        <p className="text-sm text-muted-foreground">{DESCRIPTION[step.at]}</p>
      </header>
      <StepMarker steps={STEPS} current={STEP_INDEX[step.at]} />
      <section className="rounded-lg border bg-card p-5 text-sm shadow-xs">
        {me.isPending ? (
          <p className="text-sm text-muted-foreground">Loading…</p>
        ) : me.isError ? (
          <p role="alert" className="text-sm text-destructive">
            {refusalText(me.error)}
          </p>
        ) : organizationId === null ? (
          <p role="alert" className="text-sm text-destructive">
            Join an organization first. An agent connects to a vault in one.
          </p>
        ) : step.at === "code" ? (
          <CodeForm
            organizationId={organizationId}
            onFound={(signup, userCode) =>
              setStep({ at: "decide", signup, userCode })
            }
          />
        ) : step.at === "decide" ? (
          <DecideForm
            signup={step.signup}
            userCode={step.userCode}
            organizations={me.data.organizations}
            organizationId={organizationId}
            onOrganizationChange={setPickedOrganization}
            onDecided={(decision) =>
              setStep({ at: "done", decision, agentName: step.signup.name })
            }
          />
        ) : step.decision.kind === "approved" ? (
          <p role="status" className="flex items-start gap-2">
            <CircleCheck
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-primary"
            />
            <span>
              Approved. {step.agentName ?? "The agent"} connects to{" "}
              <span className="font-medium">{step.decision.vaultName}</span> on
              its next check, in a few seconds.
            </span>
          </p>
        ) : (
          <p role="status" className="flex items-start gap-2">
            <CircleX
              aria-hidden="true"
              className="mt-0.5 size-4 shrink-0 text-muted-foreground"
            />
            <span>Denied. Nothing was connected.</span>
          </p>
        )}
      </section>
    </main>
  );
};
