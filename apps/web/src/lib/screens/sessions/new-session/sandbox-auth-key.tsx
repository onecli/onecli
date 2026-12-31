"use client";

import { useState } from "react";
import Link from "next/link";
import { KeyRound } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  useCreateAuthKey,
  useNamedMachine,
  useVaultMachines,
} from "@/hooks/use-machines";
import type { Machine } from "@/lib/api/v2-machines";
import { CopyField } from "@/lib/components/copy-field";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { machinePath } from "@/lib/navigation";
import { IDLE_END_WORDS } from "@/lib/screens/machines/machine-words";
import { requestIdOf } from "@/lib/screens/refusals";
import type { Sandbox } from "../sandboxes";
import { authKeyName, authKeyRefusalWords } from "./new-session-words";
import type { NewSessionVault } from "./new-session-vault";

export interface SandboxAuthKeyProps {
  orgId: string;
  vault: NewSessionVault;
  sandbox: Sandbox;
  /** The key is on screen: a click beside the dialog must not close it. */
  onKeyShown: () => void;
  /** A call is on its way: the dialog must not close under it. */
  onPendingChange: (pending: boolean) => void;
}

/**
 * "Create auth key": one machine per sandbox kind in the vault ("E2B
 * sandboxes"), made the first time and given one more key each time
 * after. Nobody names or picks a machine here: that lives on Access,
 * Machines. The key lives in this component's state and nowhere else:
 * not the query cache, the URL or storage, and it is gone when the
 * dialog closes.
 */
export const SandboxAuthKey = ({
  orgId,
  vault,
  sandbox,
  onKeyShown,
  onPendingChange,
}: SandboxAuthKeyProps) => {
  const machines = useVaultMachines(vault.id, null);
  const named = useNamedMachine();
  const createKey = useCreateAuthKey();
  const [made, setMade] = useState<Machine | null>(null);
  const [key, setKey] = useState<string | null>(null);

  const listed =
    machines.data?.data.find((m) => m.name === sandbox.machineName) ?? null;
  const machine = made ?? listed;
  const allowed = machine ? machine.canChange : vault.canManage;
  const busy = named.isPending || createKey.isPending;
  const error = createKey.error ?? named.error;

  const create = async () => {
    if (busy) return;
    onPendingChange(true);
    try {
      const target =
        machine ??
        (await named.mutateAsync({
          vaultId: vault.id,
          name: sandbox.machineName,
        }));
      setMade(target);
      // A paused machine's keys are refused: the line says so instead.
      if (target.paused) return;
      await createKey.mutateAsync({
        machineId: target.id,
        authKey: { name: authKeyName(new Date()) },
        reveal: (token) => {
          setKey(token);
          onKeyShown();
        },
      });
    } catch {
      // Shown under the button: the mutation holds it.
    } finally {
      onPendingChange(false);
    }
  };

  if (key !== null)
    return (
      <div className="panel-enter flex flex-col gap-1.5">
        <CopyField value={key} label="The auth key" autoFocus />
        <p className="text-muted-foreground text-sm">
          Set it as{" "}
          <code className="text-foreground font-mono text-xs" translate="no">
            ONECLI_AUTH_KEY
          </code>{" "}
          there. Shown once. {IDLE_END_WORDS}.
        </p>
      </div>
    );

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button
          type="button"
          variant="outline"
          loading={busy}
          disabled={!allowed || machine?.paused === true}
          onClick={() => void create()}
        >
          {busy ? null : <KeyRound aria-hidden="true" />}
          {busy ? "Creating…" : "Create auth key"}
        </Button>
        <span className="text-muted-foreground text-[13px]">
          {!allowed ? (
            `Only a manager of ${vault.name} can create one.`
          ) : machine?.paused ? (
            <>
              {machine.name} is paused.{" "}
              <Link
                href={machinePath(orgId, vault.id, machine.id)}
                className={TEXT_LINK_CLASS}
              >
                Turn it on
              </Link>
            </>
          ) : machine ? (
            "Skip this if it already has one."
          ) : (
            `It only starts sessions on ${vault.name}.`
          )}
        </span>
      </div>
      {error ? (
        <p role="alert" className="text-destructive text-sm">
          {authKeyRefusalWords(error)}
          <RequestIdLine requestId={requestIdOf(error)} />
        </p>
      ) : null}
    </div>
  );
};
