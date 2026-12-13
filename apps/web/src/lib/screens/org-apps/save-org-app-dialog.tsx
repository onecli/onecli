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
import { saveEffect } from "./org-app-words";

export interface SaveOrgAppDialogProps {
  /** The app's name, or its group's: "GitHub", "Google". */
  name: string;
  /** The connected accounts the save disconnects, as the API counted. */
  count: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The person said yes. The form sends the save and shows its outcome. */
  onConfirm: () => void;
}

/**
 * Asked before a save that disconnects accounts. Nothing is sent before
 * the person confirms here.
 */
export const SaveOrgAppDialog = ({
  name,
  count,
  open,
  onOpenChange,
  onConfirm,
}: SaveOrgAppDialogProps) => (
  <AlertDialog open={open} onOpenChange={onOpenChange}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle className="break-words">
          Save your {name} OAuth app?
        </AlertDialogTitle>
        <AlertDialogDescription>
          {saveEffect(count, name)}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction onClick={onConfirm}>
          Save and disconnect
        </AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
);
