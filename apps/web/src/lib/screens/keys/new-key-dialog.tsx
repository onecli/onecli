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
import { CreatedKey } from "./created-key";
import { createKeyProblem, expiresInDays } from "./key-words";
import { EMPTY_KEY_DRAFT, NewKeyForm, type NewKeyDraft } from "./new-key-form";

export interface NewKeyDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * "New API key": the fields, then the key, once.
 *
 * The key lives in this component's state and nowhere else. It is not in
 * the query cache (the mutation hands it over and returns the row without
 * it), not in the URL and not in storage, and it is dropped when the
 * dialog closes.
 */
export const NewKeyDialog = ({ open, onOpenChange }: NewKeyDialogProps) => {
  const createKey = useCreateApiKey();
  const [draft, setDraft] = useState<NewKeyDraft>(EMPTY_KEY_DRAFT);
  const [token, setToken] = useState<string | null>(null);

  const forget = () => {
    setToken(null);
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
      .then(() => createKey.reset())
      // A refusal is drawn from `createKey.error` by the form.
      .catch(() => undefined);
  };

  const created = token !== null;

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        // A click beside the dialog must not throw the key away.
        onInteractOutside={(event) => {
          if (created) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {created ? "Copy your key now" : "New API key"}
          </DialogTitle>
          <DialogDescription>
            {created
              ? "This is the only time the key is shown."
              : "A key lets your own code or scripts call the OneCLI API."}
          </DialogDescription>
        </DialogHeader>
        {created ? (
          <CreatedKey token={token} onDone={() => close(false)} />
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
