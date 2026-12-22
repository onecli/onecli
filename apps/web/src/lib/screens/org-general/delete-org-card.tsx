"use client";

import { useId, useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@onecli/ui/components/alert-dialog";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { useDeleteOrg } from "@/hooks/use-org-general";
import { SettingsActionCard } from "@/lib/screens/settings/settings-action-card";

export interface DeleteOrgCardProps {
  orgId: string;
  name: string;
}

/**
 * The danger card: delete the organization, its vaults and everything in
 * them. The person types the name to confirm, and the dialog stays open
 * until the server answers, so a refusal shows where they are looking. Once
 * it is deleted, the dialog stays until the next page shows.
 */
export const DeleteOrgCard = ({ orgId, name }: DeleteOrgCardProps) => {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const remove = useDeleteOrg(orgId);
  const fieldId = useId();
  const confirmed = typed.trim() === name;
  const busy = remove.isPending || remove.isSuccess;

  const close = (next: boolean) => {
    if (busy) return;
    if (!next) {
      setTyped("");
      remove.reset();
    }
    setOpen(next);
  };

  return (
    <SettingsActionCard
      danger
      title="Delete organization"
      description={`Deletes ${name}, its vaults and every service in them. Its agent sessions end. This cannot be undone.`}
      action={{ label: "Delete organization", onClick: () => setOpen(true) }}
    >
      <AlertDialog open={open} onOpenChange={close}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its vaults and every service in them are deleted, and its agent
              sessions end. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={fieldId}>Type the name to confirm</Label>
            <Input
              id={fieldId}
              value={typed}
              autoComplete="off"
              spellCheck={false}
              placeholder={name}
              disabled={busy}
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
          {remove.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {remove.error.message}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            {/* A plain button, not the dialog's own action: that one would
                close the dialog, and a refusal shows here. */}
            <Button
              variant="destructive"
              loading={busy}
              disabled={!confirmed}
              onClick={() =>
                remove.mutate(undefined, {
                  onSuccess: () => toast.success(`${name} deleted`),
                })
              }
            >
              {busy ? "Deleting…" : "Delete organization"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsActionCard>
  );
};
