"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useSignedInDevice } from "@/hooks/use-devices";
import { CopyField } from "@/lib/components/copy-field";
import { CliSetupStep } from "@/lib/screens/onboarding/cli-setup-step";
import { AccessField } from "./access-field";
import { AgentPicker } from "./agent-picker";
import {
  COMPUTER_AGENTS,
  OTHER_AGENT,
  OTHER_AGENT_COMMAND,
  runCommand,
} from "./computer-agents";
import { LiveFooter } from "./live-footer";
import { vaultRef } from "./service-refs";
import { StepHeader, type StepHeaderProps } from "./step-header";
import { useArrivalWatch } from "./use-live-watch";
import type { SessionAccess } from "./use-session-access";
import type { NewSessionVault } from "./new-session-vault";

export interface ComputerStepProps extends Pick<
  StepHeaderProps,
  "onBack" | "titleRef"
> {
  orgId: string;
  vault: NewSessionVault;
  access: SessionAccess;
  onDone: () => void;
}

/** The longest command the Other agent's field takes. */
const OTHER_COMMAND_MAX = 100;

/**
 * My computer: no token. One command starts the agent through OneCLI, as
 * this computer's sign-in (`onecli run`), and ends its session when the
 * agent exits. A computer that is not signed in yet gets the two lines
 * before it.
 */
export const ComputerStep = ({
  orgId,
  vault,
  access,
  onBack,
  titleRef,
  onDone,
}: ComputerStepProps) => {
  const agentLabel = useId();
  const otherId = useId();
  const [agentId, setAgentId] = useState(COMPUTER_AGENTS[0]?.id ?? OTHER_AGENT);
  const [other, setOther] = useState("");
  const [setupShown, setSetupShown] = useState(false);
  const signedIn = useSignedInDevice(orgId);
  const watch = useArrivalWatch(vault.id, {
    starter: "device",
    provider: null,
    machineName: null,
  });

  const agent = COMPUTER_AGENTS.find((known) => known.id === agentId) ?? null;
  const command = agent
    ? agent.command
    : other.trim().replace(/\s+/g, " ") || OTHER_AGENT_COMMAND;
  const name = agent?.kind.label ?? "Your agent";
  // No command until the services it names are known: one drawn sooner
  // would give every service.
  const line =
    access.refs === undefined
      ? null
      : runCommand({ vault: vaultRef(vault), services: access.refs, command });
  // Until the check answers, the computer reads as signed in: the
  // command is what everyone needs, and the setup lines only join it.
  const setup = setupShown || signedIn.data === false;

  return (
    <>
      <StepHeader title="On my computer" onBack={onBack} titleRef={titleRef} />
      <div className="flex min-w-0 flex-col gap-5">
        <div className="flex flex-col gap-2">
          <span id={agentLabel} className="text-sm font-medium">
            Which agent?
          </span>
          <AgentPicker
            value={agentId}
            onChange={setAgentId}
            labelledBy={agentLabel}
          />
          {agent === null ? (
            <div className="flex items-center gap-2">
              <label
                htmlFor={otherId}
                className="text-muted-foreground shrink-0 text-sm"
              >
                Agent command
              </label>
              <Input
                id={otherId}
                value={other}
                maxLength={OTHER_COMMAND_MAX}
                placeholder={OTHER_AGENT_COMMAND}
                autoComplete="off"
                spellCheck={false}
                className="h-8 max-w-56 font-mono text-xs"
                onChange={(event) => setOther(event.target.value)}
              />
            </div>
          ) : null}
        </div>

        {/* What the agent gets, over the command that gives it. */}
        <AccessField who={agent ? name : "It"} access={access} />

        {access.none || access.failed ? null : (
          <div className="flex flex-col gap-3 text-sm">
            {setup ? <CliSetupStep /> : null}
            <div className="flex flex-col gap-1.5">
              <p className="font-medium">
                {setup ? "Run your agent" : "Run this in your terminal"}
              </p>
              {line === null ? (
                <Skeleton
                  role="status"
                  aria-label="Loading the command"
                  className="h-9 w-full"
                />
              ) : (
                <CopyField
                  value={line}
                  label="The command to run"
                  copyLabel="Copy the command"
                />
              )}
            </div>
            {setup ? null : (
              <Button
                type="button"
                variant="link"
                size="xs"
                className="text-muted-foreground self-start px-0"
                onClick={() => setSetupShown(true)}
              >
                New computer? Install and sign in first
              </Button>
            )}
          </div>
        )}
      </div>
      <LiveFooter
        orgId={orgId}
        vaultId={vault.id}
        watch={watch}
        waiting={`Waiting for ${agent ? name : "your agent"} to start…`}
        connected={`${name} is connected. Waiting for its first call…`}
        nameOf={access.nameOf}
        onDone={onDone}
      />
    </>
  );
};
