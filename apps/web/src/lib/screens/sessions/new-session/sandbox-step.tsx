"use client";

import { useState } from "react";
import { Box } from "lucide-react";
import { API_ORIGIN } from "@/lib/api-fetch";
import { AppMark } from "@/lib/components/app-mark";
import { PromptCopy } from "@/lib/screens/onboarding/prompt-copy";
import type { Sandbox } from "../sandboxes";
import { AccessField } from "./access-field";
import { LiveFooter } from "./live-footer";
import { NumberedStep } from "./numbered-step";
import type { NewSessionVault } from "./new-session-vault";
import { SandboxAuthKey } from "./sandbox-auth-key";
import { SandboxPromptSkeleton } from "./sandbox-prompt-skeleton";
import { sandboxPrompt, type SandboxStarter } from "./sandbox-prompts";
import { vaultRef } from "./service-refs";
import { StarterToggle } from "./starter-toggle";
import { StepHeader, type StepHeaderProps } from "./step-header";
import { useArrivalWatch } from "./use-live-watch";
import type { SessionAccess } from "./use-session-access";

export interface SandboxStepProps extends Pick<
  StepHeaderProps,
  "onBack" | "titleRef"
> {
  orgId: string;
  vault: NewSessionVault;
  sandbox: Sandbox;
  access: SessionAccess;
  /** An auth key is on screen: a click beside the dialog must not close
   *  it. */
  onSecretShown: () => void;
  onPendingChange: (pending: boolean) => void;
  onDone: () => void;
}

/**
 * One sandbox's setup: who creates the sandboxes decides the credential.
 * The person's coding agent uses their sign-in, so it needs only the
 * prompt. A server or CI job gets an auth key first. Either way the
 * prompt sends the agent to the provider's docs, and holds no secret.
 */
export const SandboxStep = ({
  orgId,
  vault,
  sandbox,
  access,
  onBack,
  titleRef,
  onSecretShown,
  onPendingChange,
  onDone,
}: SandboxStepProps) => {
  // Modal's sandboxes start only from code: there is nothing to choose.
  const [starter, setStarter] = useState<SandboxStarter>(
    sandbox.terminal ? "agent" : "server",
  );
  const [keyShown, setKeyShown] = useState(false);
  const [creating, setCreating] = useState(false);
  // A coding agent labels its sessions with the provider. A server's code
  // may not (Docker's), but its sessions come from the step's machine.
  const watch = useArrivalWatch(
    vault.id,
    starter === "agent"
      ? { starter: "device", provider: sandbox.provider, machineName: null }
      : {
          starter: "machine",
          provider: null,
          machineName: sandbox.machineName,
        },
  );
  // No prompt until the services it names are known: one drawn sooner
  // would give every service.
  const { refs } = access;
  const prompt =
    refs === undefined
      ? undefined
      : sandboxPrompt({
          sandbox,
          starter,
          vault: vaultRef(vault),
          services: refs,
          apiOrigin: API_ORIGIN,
        });
  const one = sandbox.boxes === "containers" ? "container" : "sandbox";
  const promptBox =
    access.none || access.failed ? null : prompt === undefined ? (
      <SandboxPromptSkeleton
        shape={
          sandboxPrompt({
            sandbox,
            starter,
            vault: vaultRef(vault),
            services: null,
            apiOrigin: API_ORIGIN,
          }) ?? ""
        }
      />
    ) : prompt ? (
      <PromptCopy prompt={prompt} />
    ) : (
      <p role="alert" className="text-sm">
        Could not show the prompt. Check the API address.
      </p>
    );

  return (
    <>
      <StepHeader
        title={sandbox.title}
        // Back would drop an auth key that is shown only once, or one on
        // its way.
        onBack={keyShown ? undefined : onBack}
        backDisabled={creating}
        titleRef={titleRef}
        mark={
          sandbox.icon ? (
            <AppMark
              icon={sandbox.icon}
              darkIcon={sandbox.darkIcon}
              size={20}
            />
          ) : (
            <Box aria-hidden="true" className="size-5" />
          )
        }
      />
      <div className="flex min-w-0 flex-col gap-5">
        {sandbox.terminal ? (
          <StarterToggle
            boxes={sandbox.boxes}
            value={starter}
            onChange={setStarter}
          />
        ) : null}
        <AccessField who={`Each ${one}`} access={access} />
        {/* Both stay mounted, so an auth key on screen is not lost when
            the person looks at the other choice. The prompt is drawn
            only in the one shown, and with no service picked there is
            none: its heading goes with it. */}
        <section
          hidden={starter !== "agent" || access.none}
          className="panel-enter flex flex-col gap-2"
        >
          <h3 className="text-sm font-semibold">
            Paste this into your coding agent
          </h3>
          {starter === "agent" ? promptBox : null}
        </section>
        <ol
          hidden={starter !== "server"}
          className="panel-enter flex flex-col gap-5"
        >
          <NumberedStep
            n={1}
            title="An auth key for your server or CI"
            done={keyShown}
          >
            <SandboxAuthKey
              orgId={orgId}
              vault={vault}
              sandbox={sandbox}
              onKeyShown={() => {
                setKeyShown(true);
                onSecretShown();
              }}
              onPendingChange={(pending) => {
                setCreating(pending);
                onPendingChange(pending);
              }}
            />
          </NumberedStep>
          {access.none ? null : (
            <NumberedStep n={2} title="Paste this into your coding agent">
              {starter === "server" ? promptBox : null}
            </NumberedStep>
          )}
        </ol>
      </div>
      <LiveFooter
        orgId={orgId}
        vaultId={vault.id}
        watch={watch}
        waiting={`Waiting for the first ${one}…`}
        connected={`The first ${one} is connected. Waiting for its first call…`}
        nameOf={access.nameOf}
        onDone={onDone}
      />
    </>
  );
};
