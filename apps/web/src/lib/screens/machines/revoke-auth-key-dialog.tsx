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
import { useRevokeAuthKey } from "@/hooks/use-machines";
import type { AuthKey } from "@/lib/api/v2-machines";
import { CheckboxRow } from "@/lib/components/checkbox-row";
import { PendingLabel } from "@/lib/components/pending-label";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { revokeAuthKeyProblem } from "./machine-words";

export interface RevokeAuthKeyDialogProps {
  machineId: string;
  /** The auth key to revoke. Kept while the dialog closes. */
  authKey: Pick<AuthKey, "id" | "name"> | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Where the keyboard goes when the dialog has closed. */
  onCloseAutoFocus: (event: Event) => void;
}

/**
 * "Revoke auth key?", from a row of a machine's auth keys. The agent
 * sessions the key started belong to the machine and keep running, unless
 * the person ticks the box. Nothing is sent before they confirm here.
 */
export const RevokeAuthKeyDialog = ({
  machineId,
  authKey,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: RevokeAuthKeyDialogProps) => {
  const revoke = useRevokeAuthKey();
  const [endSessions, setEndSessions] = useState(false);
  const problem = revoke.isError ? revokeAuthKeyProblem(revoke.error) : null;

  const close = (next: boolean) => {
    if (!revoke.isPending) onOpenChange(next);
  };

  const confirm = () => {
    if (!authKey || revoke.isPending) return;
    revoke
      .mutateAsync({ machineId, keyId: authKey.id, endSessions })
      .then(() => onOpenChange(false))
      // The refusal is drawn from `revoke.error` below.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={open && authKey !== null} onOpenChange={close}>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          // The next key starts from the box unticked again.
          revoke.reset();
          setEndSessions(false);
          onCloseAutoFocus(event);
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            Revoke &ldquo;{authKey?.name}&rdquo;?
          </AlertDialogTitle>
          <AlertDialogDescription>
            Anything that starts agent sessions with this auth key is refused at
            once. This cannot be undone.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <CheckboxRow
          label="Also end the sessions started with this key"
          line={
            endSessions
              ? "Their tokens stop working at once."
              : "They keep running until they end or someone ends them."
          }
          checked={endSessions}
          onCheckedChange={setEndSessions}
          disabled={revoke.isPending}
        />
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={revoke.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={revoke.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={revoke.isPending}
              busy="Revoking…"
              idle="Revoke auth key"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
