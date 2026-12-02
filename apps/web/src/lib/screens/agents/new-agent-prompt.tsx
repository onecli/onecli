"use client";

import { useId, useState } from "react";
import Link from "next/link";
import { Check, Copy } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useNextAgentArrival } from "@/hooks/use-connected-agents";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { usePersonalVault } from "@/hooks/use-vaults";
import { connectedAgentPath } from "@/lib/navigation";
import {
  VaultPicker,
  type PickedVault,
} from "@/lib/screens/items/vault-picker";
import { PromptBox } from "@/lib/screens/onboarding/prompt-box";
import { PASTE_INTO_YOUR_AGENT } from "@/lib/screens/your-agent/sign-in-card-layout";
import { useApiScope } from "@/providers/api-scope-provider";
import { AgentArrivalStatus } from "./agent-arrival-status";
import { AgentHostToggle } from "./agent-host-toggle";
import {
  AGENT_HOST_WORDS,
  buildAgentPrompt,
  type AgentHost,
} from "./agent-prompt";
import { AGENT_NAME_MAX } from "./rename-agent-dialog";

export interface NewAgentPromptProps {
  /** The vault picked first, when the dialog opens from one. Unset: the
   *  person's Personal vault. */
  vault?: PickedVault;
  /** Closes the dialog. */
  onDone: () => void;
}

/**
 * Connect an agent's body: which vault, where it runs and an optional name
 * make one prompt for the person's signed-in agent, which connects the new
 * one. Nothing is made here: no token, no command. Once the prompt is
 * copied it waits for the new agent on the vault. It mounts with the
 * dialog's content, so every open starts fresh.
 */
export const NewAgentPrompt = ({
  vault: firstVault,
  onDone,
}: NewAgentPromptProps) => {
  const vaultLabel = useId();
  const hostLabel = useId();
  const nameId = useId();
  const { organizationId } = useApiScope();
  const [picked, setPicked] = useState<PickedVault | null>(firstVault ?? null);
  // No vault given and none picked yet: the person's own Personal vault.
  const personalVault = usePersonalVault({ enabled: !firstVault });
  const vault: PickedVault | null =
    picked ??
    (personalVault.data
      ? {
          id: personalVault.data.id,
          name: personalVault.data.name,
          personal: true,
        }
      : null);
  const vaultPending = vault === null && personalVault.isPending;
  const [host, setHost] = useState<AgentHost>("boat");
  const [name, setName] = useState("");
  const [copyFailed, setCopyFailed] = useState(false);
  const { copied, copy } = useCopyToClipboard();
  const arrival = useNextAgentArrival(vault?.id ?? null);
  const prompt = vault
    ? buildAgentPrompt({ vault: vault.name, host, name })
    : null;

  const copyPrompt = async () => {
    if (!prompt) return;
    const ok = await copy(prompt);
    setCopyFailed(!ok);
    if (ok) await arrival.start();
  };

  return (
    <>
      <div className="flex min-w-0 flex-col gap-5">
        <div className="flex flex-col gap-2">
          <span id={vaultLabel} className="text-sm font-medium">
            Vault
          </span>
          {vaultPending ? (
            <Skeleton className="h-9 w-full" />
          ) : (
            <VaultPicker
              labelledBy={vaultLabel}
              value={vault}
              onChange={setPicked}
              placeholder="Pick a vault"
              className="h-9 w-full"
            />
          )}
        </div>
        <div className="flex min-w-0 flex-col gap-2">
          <span id={hostLabel} className="text-sm font-medium">
            Runs on
          </span>
          <AgentHostToggle
            value={host}
            onChange={setHost}
            labelledBy={hostLabel}
          />
        </div>
        <div className="flex flex-col gap-2">
          <label htmlFor={nameId} className="text-sm font-medium">
            Name <span className="text-muted-foreground">(optional)</span>
          </label>
          <Input
            id={nameId}
            value={name}
            maxLength={AGENT_NAME_MAX}
            autoComplete="off"
            spellCheck={false}
            placeholder={`e.g. ${AGENT_HOST_WORDS[host].example}`}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
        <div className="flex flex-col gap-2">
          <PromptBox
            label={PASTE_INTO_YOUR_AGENT}
            action={
              <Button
                size="sm"
                disabled={!prompt}
                aria-label={copied ? "Copied" : "Copy prompt"}
                onClick={() => void copyPrompt()}
              >
                {copied ? (
                  <Check aria-hidden="true" />
                ) : (
                  <Copy aria-hidden="true" />
                )}
                {copied ? "Copied" : "Copy"}
              </Button>
            }
          >
            {prompt ? (
              <p
                aria-label="Prompt"
                className="break-words whitespace-pre-wrap"
                translate="no"
              >
                {prompt}
              </p>
            ) : vaultPending ? (
              <div aria-hidden="true" className="flex flex-col gap-2 py-0.5">
                <Skeleton className="h-4 w-full" />
                <Skeleton className="h-4 w-1/2" />
              </div>
            ) : (
              <p className="text-muted-foreground">
                Pick a vault to see the prompt.
              </p>
            )}
          </PromptBox>
          {copyFailed ? (
            <p role="alert" className="text-destructive text-sm">
              Could not copy. Select the prompt and copy it by hand.
            </p>
          ) : null}
          <AgentArrivalStatus arrival={arrival} />
        </div>
      </div>
      <DialogFooter>
        {arrival.agent && organizationId ? (
          <Button asChild>
            <Link href={connectedAgentPath(organizationId, arrival.agent.id)}>
              Open agent
            </Link>
          </Button>
        ) : null}
        <Button variant="outline" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
};
