"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useCreateApiKey } from "@/hooks/use-keys";
import { ConfirmItsYou } from "./confirm-its-you";
import { CreatedKey } from "./created-key";
import { EMPTY_KEY_DRAFT, parkKeyDraft } from "./key-draft";
import {
  createKeyProblem,
  expiresInDays,
  needsConfirmation,
} from "./key-words";
import { NewKeyForm, type NewKeyDraft } from "./new-key-form";

export interface NewKeyDialogProps {
  orgId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What the fields start with: a draft kept over a sign-in, or nothing. */
  initialDraft?: NewKeyDraft;
  /** True when this sign-in has a password the server can check. */
  canCheckPassword: boolean;
  /** Signs the person out, so they can sign in again. */
  onSignInAgain: () => void;
}

/**
 * "New API key": the fields, then "Confirm it's you" when the server asks
 * for it, then the key, once.
 *
 * The key lives in this component's state and nowhere else. It is not in
 * the query cache (the mutation hands it over and returns the row without
 * it), not in the URL and not in storage, and it is dropped when the
 * dialog closes.
 */
export const NewKeyDialog = ({
  orgId,
  open,
  onOpenChange,
  initialDraft = EMPTY_KEY_DRAFT,
  canCheckPassword,
  onSignInAgain,
}: NewKeyDialogProps) => {
  const createKey = useCreateApiKey();
  const [draft, setDraft] = useState<NewKeyDraft>(initialDraft);
  const [token, setToken] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);

  const forget = () => {
    setToken(null);
    setConfirming(false);
    setDraft(EMPTY_KEY_DRAFT);
    createKey.reset();
  };

  const close = (next: boolean) => {
    if (createKey.isPending) return;
    if (!next) forget();
    onOpenChange(next);
  };

  const submit = () => {
    if (createKey.isPending) return;
    createKey
      .mutateAsync({
        key: {
          name: draft.name.trim(),
          permissions: [...draft.permissions],
          expiresInDays: expiresInDays(draft.expiry),
        },
        reveal: setToken,
      })
      .then(() => {
        setConfirming(false);
        createKey.reset();
      })
      .catch((error: unknown) => {
        // The one refusal that is a next step. Any other is drawn from
        // `createKey.error` by the form.
        if (needsConfirmation(error)) {
          setConfirming(true);
          createKey.reset();
        } else {
          setConfirming(false);
        }
      });
  };

  const step = token !== null ? "created" : confirming ? "confirm" : "form";

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        // A click beside the dialog must not throw the key away.
        onInteractOutside={(event) => {
          if (step === "created") event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {step === "created"
              ? "Copy your key now"
              : step === "confirm"
                ? "Confirm it's you"
                : "New API key"}
          </DialogTitle>
          <DialogDescription>
            {step === "created"
              ? "This is the only time the key is shown."
              : step === "confirm"
                ? "A key acts as you, so OneCLI checks it is still you before it makes one."
                : "A key lets your own code or scripts call the OneCLI API."}
          </DialogDescription>
        </DialogHeader>
        {step === "created" && token !== null ? (
          <CreatedKey token={token} onDone={() => close(false)} />
        ) : step === "confirm" ? (
          <ConfirmItsYou
            canCheckPassword={canCheckPassword}
            busy={createKey.isPending}
            onConfirmed={submit}
            onBack={() => setConfirming(false)}
            onSignInAgain={() => {
              parkKeyDraft(orgId, draft);
              onSignInAgain();
            }}
          />
        ) : (
          <NewKeyForm
            draft={draft}
            onChange={(next) => {
              setDraft(next);
              if (createKey.isError) createKey.reset();
            }}
            pending={createKey.isPending}
            problem={
              createKey.isError ? createKeyProblem(createKey.error) : null
            }
            onSubmit={submit}
            onCancel={() => close(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
};
