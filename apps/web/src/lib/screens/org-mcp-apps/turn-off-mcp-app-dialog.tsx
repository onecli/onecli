"use client";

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
import { useSetOrgMcpApp } from "@/hooks/use-org-mcp-apps";
import { refusalText } from "@/lib/api/v2-client";
import type { OrgMcpApp } from "@/lib/api/v2-mcp";
import { PendingLabel } from "@/lib/components/pending-label";
import { RequestIdLine } from "@/lib/components/request-id-line";
import { requestIdOf } from "@/lib/screens/refusals";
import { turnOffWords } from "./mcp-app-words";

export interface TurnOffMcpAppDialogProps {
  /** The app to turn off. Null: the dialog is closed. */
  app: OrgMcpApp | null;
  onClose: () => void;
}

/**
 * Turning a chat app off waits here until the person confirms it: it ends
 * every connection the app has to the organization's vaults. The dialog
 * stays open until the API answers, so a refusal shows in it.
 */
export const TurnOffMcpAppDialog = ({
  app,
  onClose,
}: TurnOffMcpAppDialogProps) => {
  const turnOff = useSetOrgMcpApp();
  const words = app ? turnOffWords(app) : null;

  const close = (open: boolean) => {
    if (open || turnOff.isPending) return;
    turnOff.reset();
    onClose();
  };

  // The button is disabled while the write is out: one click, one write.
  const confirm = () => {
    if (!app || turnOff.isPending) return;
    turnOff
      .mutateAsync({ app, allowed: false })
      .then(() => {
        turnOff.reset();
        onClose();
      })
      .catch(() => undefined);
  };

  return (
    <AlertDialog open={app !== null} onOpenChange={close}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{words?.title}</AlertDialogTitle>
          <AlertDialogDescription>{words?.body}</AlertDialogDescription>
        </AlertDialogHeader>
        {turnOff.isError ? (
          <p role="alert" className="text-destructive text-sm">
            {refusalText(turnOff.error)}
            <RequestIdLine requestId={requestIdOf(turnOff.error)} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={turnOff.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={turnOff.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={turnOff.isPending}
              busy="Turning off…"
              idle="Turn off"
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
