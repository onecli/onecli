"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useCreateAuthKey, useCreateMachine } from "@/hooks/use-machines";
import type { Machine } from "@/lib/api/v2-machines";
import { machinePath } from "@/lib/navigation";
import { useAddAttempt } from "@/lib/screens/add-service/use-add-attempt";
import type { KeyProblem } from "@/lib/screens/keys/key-words";
import { CreatedAuthKey } from "./created-auth-key";
import { FirstKeyFailed } from "./first-key-failed";
import {
  AUTH_KEY_SHOWN_WORDS,
  DEFAULT_AUTH_KEY_EXPIRY,
  FIRST_AUTH_KEY_NAME,
  FIRST_KEY_LOST,
  createAuthKeyProblem,
  createMachineProblem,
  isFirstKeyLost,
} from "./machine-words";
import { NewMachineForm, type NewMachineDraft } from "./new-machine-form";

export interface NewMachineDialogProps {
  orgId: string;
  vaultId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus?: (event: Event) => void;
}

const EMPTY_DRAFT: NewMachineDraft = {
  name: "",
  description: "",
  expiry: DEFAULT_AUTH_KEY_EXPIRY,
};

const STEP_WORDS = {
  form: {
    title: "New machine",
    description:
      "A machine for a CI job, a server or a sandbox. It gets one auth key now, and can start agent sessions on this vault and nothing else.",
  },
  keyFailed: {
    title: "The auth key was not made",
    description: "The machine is there. Only its key is missing.",
  },
  key: AUTH_KEY_SHOWN_WORDS,
} as const;

/**
 * "New machine": the fields, then two calls, then the first auth key,
 * once. The machine is made with an `Idempotency-Key` held for the try,
 * so a second click or a lost answer makes one machine. Its auth key is a
 * second call with none (the API refuses one, so no copy of the key is
 * stored). When that second call is refused the machine is kept, and Try
 * again repeats only the key. A try that says the key's name is taken
 * means an earlier one made it unseen: the step then says so and offers
 * only the machine's page.
 *
 * The key lives in this component's state and nowhere else. It is not in
 * the query cache, not in the URL and not in storage, and it is dropped
 * when the dialog closes.
 */
export const NewMachineDialog = ({
  orgId,
  vaultId,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: NewMachineDialogProps) => {
  const createMachine = useCreateMachine();
  const createKey = useCreateAuthKey();
  const [draft, setDraft] = useState<NewMachineDraft>(EMPTY_DRAFT);
  const [made, setMade] = useState<Machine | null>(null);
  const [token, setToken] = useState<string | null>(null);
  // Why the first auth key was not made. Kept while Try again runs, so
  // the step does not fall back to the form under it.
  const [keyProblem, setKeyProblem] = useState<KeyProblem | null>(null);
  // The key was made and its answer never arrived: Try again cannot work.
  const [keyLost, setKeyLost] = useState(false);
  const [sending, setSending] = useState(false);
  const attempt = useAddAttempt(setSending);
  const busy = sending || createKey.isPending;

  const close = (next: boolean) => {
    if (busy) return;
    if (!next) {
      setDraft(EMPTY_DRAFT);
      setMade(null);
      setToken(null);
      setKeyProblem(null);
      setKeyLost(false);
      createMachine.reset();
      createKey.reset();
    }
    onOpenChange(next);
  };

  const makeKey = (machine: Machine) =>
    createKey
      .mutateAsync({
        machineId: machine.id,
        authKey: {
          name: FIRST_AUTH_KEY_NAME,
          expiresInDays: Number(draft.expiry),
        },
        reveal: setToken,
      })
      .catch((error: unknown) => {
        const lost = isFirstKeyLost(error);
        setKeyLost(lost);
        setKeyProblem(
          lost
            ? { message: FIRST_KEY_LOST, aboutName: false, requestId: null }
            : createAuthKeyProblem(error),
        );
      });

  const submit = async () => {
    if (busy) return;
    const description = draft.description.trim();
    const machine = {
      name: draft.name.trim(),
      ...(description && { description }),
    };
    // A refusal is `createMachine.error`, drawn by the form.
    const created = await attempt(machine, (idempotencyKey) =>
      createMachine.mutateAsync({ vaultId, machine, idempotencyKey }),
    );
    if (!created) return;
    setMade(created);
    await makeKey(created);
  };

  const step =
    token !== null ? "key" : keyProblem !== null ? "keyFailed" : "form";

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
        // A click beside the dialog must not throw the key away.
        onInteractOutside={(event) => {
          if (step === "key") event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>{STEP_WORDS[step].title}</DialogTitle>
          <DialogDescription>{STEP_WORDS[step].description}</DialogDescription>
        </DialogHeader>
        {step === "key" && token !== null ? (
          <CreatedAuthKey token={token} onDone={() => close(false)} />
        ) : step === "keyFailed" && made !== null && keyProblem !== null ? (
          <FirstKeyFailed
            name={made.name}
            href={machinePath(orgId, vaultId, made.id)}
            problem={keyProblem}
            retrying={createKey.isPending}
            onRetry={keyLost ? null : () => void makeKey(made)}
            onClose={() => close(false)}
          />
        ) : (
          <NewMachineForm
            draft={draft}
            onChange={(next) => {
              setDraft(next);
              if (createMachine.isError) createMachine.reset();
            }}
            pending={busy}
            problem={
              createMachine.isError
                ? createMachineProblem(createMachine.error)
                : null
            }
            onSubmit={() => void submit()}
            onCancel={() => close(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
};
