"use client";

import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@onecli/ui/components/alert-dialog";
import { PendingLabel } from "@/lib/components/pending-label";
import { useRevokeApiKey } from "@/hooks/use-keys";
import type { Key } from "@/lib/api/v2-keys";
import { CheckboxRow } from "@/lib/components/checkbox-row";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { revokeAuthKeysLine } from "@/lib/screens/identities/identity-words";
import { revokeKeyProblem } from "./key-words";

export interface RevokeKeyDialogProps {
  /** The key to revoke. Kept while the dialog closes. */
  apiKey: Pick<Key, "id" | "name" | "authKeyCount"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * "Revoke key?", from a row of the keys table. Nothing is sent before the
 * person confirms here. A key that made auth keys for identities offers to
 * revoke them with it, ticked: a person who turns a key off because it
 * leaked wants what it made turned off too.
 */
export const RevokeKeyDialog = ({
  apiKey,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: RevokeKeyDialogProps) => {
  const revokeKey = useRevokeApiKey();
  const [revokeAuthKeys, setRevokeAuthKeys] = useState(true);
  const madeAuthKeys = (apiKey?.authKeyCount ?? 0) > 0;
  const problem = revokeKey.isError ? revokeKeyProblem(revokeKey.error) : null;

  const close = (next: boolean) => {
    if (revokeKey.isPending) return;
    if (!next) revokeKey.reset();
    onOpenChange(next);
  };

  // `isPending` is set at once by `mutate`, and the button is disabled on
  // it: a second click cannot send a second call.
  const confirm = () => {
    if (!apiKey || revokeKey.isPending) return;
    revokeKey
      // The box's value is sent even where it is not drawn: the count may
      // be older than the key's last auth key, and revoking none is harmless.
      .mutateAsync({ id: apiKey.id, revokeAuthKeys })
      .then(() => {
        revokeKey.reset();
        onOpenChange(false);
      })
      // The refusal is drawn from `revokeKey.error` below.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && apiKey !== null} onOpenChange={close}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          // The next key starts from the box ticked again.
          setRevokeAuthKeys(true);
          onCloseAutoFocus(event);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle className="break-words">
            Revoke &ldquo;{apiKey?.name}&rdquo;?
          </AlertDialogTitle>
          <AlertDialogDescription>
            Anything using this key stops working at once, and the agent
            sessions it started end. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {madeAuthKeys ? (
          <CheckboxRow
            label="Also revoke the auth keys it made"
            line={revokeAuthKeysLine(apiKey?.authKeyCount ?? 0)}
            checked={revokeAuthKeys}
            onCheckedChange={setRevokeAuthKeys}
            disabled={revokeKey.isPending}
          />
        ) : null}
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={revokeKey.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={revokeKey.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={revokeKey.isPending}
              busy="Revoking…"
              idle="Revoke key"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
