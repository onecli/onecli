"use client";

import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@onecli/ui/components/dialog";
import { useCreateAuthKey } from "@/hooks/use-identities";
import type { Identity } from "@/lib/api/v2-identities";
import { CreatedAuthKey } from "./created-auth-key";
import {
  AUTH_KEY_SHOWN_WORDS,
  DEFAULT_AUTH_KEY_EXPIRY,
  createAuthKeyProblem,
} from "./identity-words";
import { NewAuthKeyForm, type NewAuthKeyDraft } from "./new-auth-key-form";

export interface NewAuthKeyDialogProps {
  identity: Pick<Identity, "id" | "name">;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus: (event: Event) => void;
}

const EMPTY_DRAFT: NewAuthKeyDraft = {
  name: "",
  expiry: DEFAULT_AUTH_KEY_EXPIRY,
};

/**
 * "New auth key" for an identity: the fields, then the key, once. An
 * identity may hold several live keys, so a new one replaces an old one
 * with no gap: make it, move the job to it, then revoke the old one.
 *
 * The key lives in this component's state and nowhere else. It is not in
 * the query cache (the mutation hands it over and returns the row without
 * it), not in the URL and not in storage, and it is dropped when the
 * dialog closes.
 */
export const NewAuthKeyDialog = ({
  identity,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: NewAuthKeyDialogProps) => {
  const createKey = useCreateAuthKey();
  const [draft, setDraft] = useState<NewAuthKeyDraft>(EMPTY_DRAFT);
  const [token, setToken] = useState<string | null>(null);

  const close = (next: boolean) => {
    if (createKey.isPending) return;
    if (!next) {
      setToken(null);
      setDraft(EMPTY_DRAFT);
      createKey.reset();
    }
    onOpenChange(next);
  };

  const submit = () => {
    if (createKey.isPending) return;
    createKey
      .mutateAsync({
        identityId: identity.id,
        authKey: {
          name: draft.name.trim(),
          expiresInDays: Number(draft.expiry),
        },
        reveal: setToken,
      })
      // The refusal is drawn from `createKey.error` by the form.
      .catch(() => undefined);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        className="sm:max-w-md"
        onCloseAutoFocus={onCloseAutoFocus}
        // A click beside the dialog must not throw the key away.
        onInteractOutside={(event) => {
          if (token !== null) event.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {token !== null ? AUTH_KEY_SHOWN_WORDS.title : "New auth key"}
          </DialogTitle>
          <DialogDescription>
            {token !== null
              ? AUTH_KEY_SHOWN_WORDS.description
              : `One more key for ${identity.name}. Its other keys keep working until you revoke them.`}
          </DialogDescription>
        </DialogHeader>
        {token !== null ? (
          <CreatedAuthKey token={token} onDone={() => close(false)} />
        ) : (
          <NewAuthKeyForm
            draft={draft}
            onChange={(next) => {
              setDraft(next);
              if (createKey.isError) createKey.reset();
            }}
            pending={createKey.isPending}
            problem={
              createKey.isError ? createAuthKeyProblem(createKey.error) : null
            }
            onSubmit={submit}
            onCancel={() => close(false)}
          />
        )}
      </DialogContent>
    </Dialog>
  );
};
