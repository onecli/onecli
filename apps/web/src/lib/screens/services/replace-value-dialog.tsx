"use client";

import { useState } from "react";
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
import { KeyValueField } from "@/lib/screens/add-service/key-value-field";
import { RequestIdLine } from "@/lib/components/request-id-line";
import {
  serviceWriteProblem,
  type ServiceWriteProblem,
  type ScreenWrite,
} from "./service-writes";

export interface ReplaceValueDialogProps<TInput> {
  /** The key's name, for the title. */
  name: string;
  /** Who uses the new value, and from when. */
  description: string;
  /** The screen's write, and what it is sent for the value typed. */
  write: ScreenWrite<TInput>;
  input: (value: string) => TInput;
  /** The refusal in words. A vault's key's, unless the screen has its own. */
  problemOf?: (error: unknown) => ServiceWriteProblem;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The dialog has closed: where the keyboard goes back to. */
  onCloseAutoFocus: (event: Event) => void;
}

/** The words for a refusal of a vault's key's new value. */
const replaceProblem = (error: unknown) =>
  serviceWriteProblem(error, "replaceValue");

/**
 * Replace a key's value. The new value lives only in this dialog: it is
 * sent once, through the screen's write, and cleared when the dialog
 * closes, whatever the outcome. A click outside does not close it.
 */
export const ReplaceValueDialog = <TInput,>({
  name,
  description,
  write,
  input,
  problemOf = replaceProblem,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: ReplaceValueDialogProps<TInput>) => {
  const [value, setValue] = useState("");

  const close = (next: boolean) => {
    if (write.isPending) return;
    if (!next) {
      write.reset();
      setValue("");
    }
    onOpenChange(next);
  };

  const confirm = () => {
    if (value.trim() === "" || write.isPending) return;
    write
      .mutateAsync(input(value))
      .then(() => {
        write.reset();
        setValue("");
        onOpenChange(false);
      })
      .catch(() => undefined);
  };

  const problem = write.isError ? problemOf(write.error) : null;

  return (
    <AlertDialog open={open} onOpenChange={close}>
      <AlertDialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>
            Replace the value of &ldquo;{name}&rdquo;
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>

        <form
          onSubmit={(event) => {
            event.preventDefault();
            confirm();
          }}
        >
          <KeyValueField
            value={value}
            onValueChange={(next) => {
              // A new value: the last refusal was about the old one.
              if (write.isError) write.reset();
              setValue(next);
            }}
            disabled={write.isPending}
            problem={problem?.message ?? null}
          />
          <RequestIdLine
            requestId={problem?.requestId}
            className="text-muted-foreground"
          />
        </form>

        <AlertDialogFooter>
          <AlertDialogCancel disabled={write.isPending}>
            Cancel
          </AlertDialogCancel>
          <Button
            variant="brand"
            disabled={value.trim() === ""}
            loading={write.isPending}
            onClick={confirm}
          >
            {write.isPending ? "Replacing…" : "Replace"}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
};
