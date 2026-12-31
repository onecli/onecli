"use client";

import { useEffect, useRef, useState } from "react";
import type { AgentSession } from "@/lib/api/v2-agent-sessions";
import type { Sandbox } from "../sandboxes";
import { ComputerStep } from "./computer-step";
import { ManualStep } from "./manual-step";
import type { NewSessionVault } from "./new-session-vault";
import { SandboxPickStep } from "./sandbox-pick-step";
import { SandboxStep } from "./sandbox-step";
import { SessionTokenStep } from "./session-token-step";
import { useSessionAccess } from "./use-session-access";
import { WhereStep } from "./where-step";

/** Where the person is in the dialog. The token step holds its token, and
 *  a sandbox step its auth key, until the dialog closes. */
type Step =
  | { at: "where" }
  | { at: "computer" }
  | { at: "sandboxes" }
  | { at: "sandbox"; sandbox: Sandbox }
  | { at: "manual" }
  | { at: "token"; token: string; session: AgentSession };

export interface NewSessionFlowProps {
  orgId: string;
  vault: NewSessionVault;
  /** A token or an auth key is on screen: a click beside the dialog must
   *  not close it. */
  onSecretShown: () => void;
  /** A call is on its way: the dialog must not close under it. */
  onPendingChange: (pending: boolean) => void;
  onDone: () => void;
}

/**
 * The steps of "New agent session": where the agent runs first, then
 * what that place needs. Mounted with the dialog's content, so every open
 * starts at the first step and a close drops what the steps hold. The
 * services ticked on one step are kept on the next.
 */
export const NewSessionFlow = ({
  orgId,
  vault,
  onSecretShown,
  onPendingChange,
  onDone,
}: NewSessionFlowProps) => {
  const [step, setStep] = useState<Step>({ at: "where" });
  const access = useSessionAccess(vault.id);
  const titleRef = useRef<HTMLHeadingElement>(null);

  // Each step, the first one too, puts the keyboard on its title: the
  // dialog then opens with no ring on a door, and a screen reader says
  // where it is. On open this runs before the dialog's own focus, which
  // leaves the keyboard where it already is inside it.
  useEffect(() => {
    titleRef.current?.focus();
  }, [step]);

  const go = (next: Step) => setStep(next);
  const where = () => go({ at: "where" });

  switch (step.at) {
    case "where":
      return (
        <WhereStep
          orgId={orgId}
          vaultId={vault.id}
          hasServices={access.hasServices}
          titleRef={titleRef}
          onOpen={(door) => go({ at: door })}
        />
      );
    case "computer":
      return (
        <ComputerStep
          orgId={orgId}
          vault={vault}
          access={access}
          titleRef={titleRef}
          onBack={where}
          onDone={onDone}
        />
      );
    case "sandboxes":
      return (
        <SandboxPickStep
          titleRef={titleRef}
          onBack={where}
          onPick={(sandbox) => go({ at: "sandbox", sandbox })}
        />
      );
    case "sandbox":
      return (
        <SandboxStep
          orgId={orgId}
          vault={vault}
          sandbox={step.sandbox}
          access={access}
          titleRef={titleRef}
          onBack={() => go({ at: "sandboxes" })}
          onSecretShown={onSecretShown}
          onPendingChange={onPendingChange}
          onDone={onDone}
        />
      );
    case "manual":
      return (
        <ManualStep
          orgId={orgId}
          vault={vault}
          titleRef={titleRef}
          onBack={where}
          onPendingChange={onPendingChange}
          onStarted={(token, session) => {
            onSecretShown();
            go({ at: "token", token, session });
          }}
        />
      );
    case "token":
      return (
        <SessionTokenStep
          orgId={orgId}
          token={step.token}
          session={step.session}
          apps={access.apps}
          titleRef={titleRef}
          onDone={onDone}
        />
      );
  }
};
