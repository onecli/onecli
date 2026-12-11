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
import { useSignOutAllDevices, useSignOutDevice } from "@/hooks/use-devices";
import type { Device } from "@/lib/api/v2-devices";
import { PendingLabel } from "@/lib/components/pending-label";
import { RequestIdLine } from "@/lib/components/request-id-line";
import {
  SIGN_OUT_ALL_SENTENCE,
  signOutProblem,
  signOutSentence,
} from "./device-words";

export interface SignOutDialogProps {
  /** The device to sign out, or null for every device. */
  device: Pick<Device, "id" | "name" | "liveSessionCount"> | null;
  onOpenChange: (open: boolean) => void;
}

/**
 * "Sign out <device>?" or "Sign out of all devices?". Nothing is sent
 * before the person confirms here. Mounted only while open.
 */
export const SignOutDialog = ({ device, onOpenChange }: SignOutDialogProps) => {
  const one = useSignOutDevice();
  const all = useSignOutAllDevices();
  const write = device ? one : all;
  const problem = write.isError ? signOutProblem(write.error) : null;

  const close = (next: boolean) => {
    if (!write.isPending) onOpenChange(next);
  };

  const confirm = () => {
    if (write.isPending) return;
    (device ? one.mutateAsync(device.id) : all.mutateAsync())
      .then(() => onOpenChange(false))
      // Shown in the dialog, which stays open.
      .catch(() => undefined);
  };

  return (
    <AlertDialog open onOpenChange={close}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {device ? `Sign out ${device.name}?` : "Sign out of all devices?"}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {device ? signOutSentence(device) : SIGN_OUT_ALL_SENTENCE}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem ? (
          <p role="alert" className="text-destructive text-sm">
            {problem.message}
            <RequestIdLine requestId={problem.requestId} />
          </p>
        ) : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={write.isPending}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={write.isPending}
            onClick={(event) => {
              // Stay open until the API answers: a refusal shows here.
              event.preventDefault();
              confirm();
            }}
          >
            <PendingLabel
              pending={write.isPending}
              busy="Signing out…"
              idle={device ? "Sign out" : "Sign out of all"}
            />
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
