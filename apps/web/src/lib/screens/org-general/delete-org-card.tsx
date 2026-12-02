"use client";

import { useId, useState } from "react";
import { useRouter } from "next/navigation";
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
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { useDeleteOrg } from "@/hooks/use-org-general";

export interface DeleteOrgCardProps {
  orgId: string;
  name: string;
}

/**
 * The danger card: delete the organization, its vaults and everything in
 * them. The person types the name to confirm, and the dialog stays open
 * until the server answers, so a refusal shows where they are looking.
 */
export const DeleteOrgCard = ({ orgId, name }: DeleteOrgCardProps) => {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const remove = useDeleteOrg(orgId);
  const fieldId = useId();
  const titleId = useId();
  const confirmed = typed.trim() === name;

  const close = (next: boolean) => {
    if (remove.isPending) return;
    if (!next) {
      setTyped("");
      remove.reset();
    }
    setOpen(next);
  };

  return (
    <section
      aria-labelledby={titleId}
      className="bg-card border-destructive/40 flex flex-col gap-4 rounded-lg border p-5 sm:flex-row sm:items-center sm:justify-between"
    >
      <div className="flex flex-col gap-1">
        <h2 id={titleId} className="text-sm font-medium">
          Delete organization
        </h2>
        <p className="text-muted-foreground text-sm">
          Deletes {name}, its vaults and every item in them. Agents in it are
          disconnected. This cannot be undone.
        </p>
      </div>
      <Button
        variant="destructive"
        className="shrink-0"
        onClick={() => setOpen(true)}
      >
        Delete organization
      </Button>
      <AlertDialog open={open} onOpenChange={close}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete {name}?</AlertDialogTitle>
            <AlertDialogDescription>
              Its vaults and every item in them are deleted, and its agents are
              disconnected. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="grid gap-2">
            <Label htmlFor={fieldId}>Type the name to confirm</Label>
            <Input
              id={fieldId}
              value={typed}
              autoComplete="off"
              placeholder={name}
              onChange={(event) => setTyped(event.target.value)}
            />
          </div>
          {remove.isError ? (
            <p role="alert" className="text-destructive text-sm">
              {remove.error.message}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>
              Cancel
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={!confirmed || remove.isPending}
              onClick={(event) => {
                // Stay open until the server answers: a refusal shows here.
                event.preventDefault();
                if (!confirmed || remove.isPending) return;
                remove
                  .mutateAsync()
                  .then(({ redirectTo }) => router.push(redirectTo))
                  .catch(() => undefined);
              }}
            >
              {remove.isPending ? "Deleting…" : "Delete organization"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
};
