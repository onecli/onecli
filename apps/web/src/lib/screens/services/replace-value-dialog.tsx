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
import { keyValueOf, type KeyValueInput } from "@/lib/api/v2-sources";
import { KeyValueField } from "@/lib/screens/add-service/key-value-field";
import { KeySourceField } from "@/lib/screens/sources/key-source-field";
import { useKeySource } from "@/lib/screens/sources/use-key-source";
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
  /** The screen's write, and what it is sent for the value typed or
   *  picked. */
  write: ScreenWrite<TInput>;
  input: (value: KeyValueInput) => TInput;
  /** The key's vault, to pick the value from a secret manager connected
   *  to it. Left out: the value can only be pasted. */
  vaultId?: string;
  /** The key's host, for a picker that finds by website. */
  host?: string;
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
 * Replace a key's value, pasted or picked from a secret manager. A
 * pasted value lives only in this dialog: it is sent once, through the
 * screen's write, and cleared when the dialog closes, whatever the
 * outcome. A click outside does not close it.
 */
export const ReplaceValueDialog = <TInput,>({
  name,
  description,
  write,
  input,
  vaultId,
  host = "",
  problemOf = replaceProblem,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: ReplaceValueDialogProps<TInput>) => {
  const [value, setValue] = useState("");
  const [source, setSource] = useKeySource(vaultId);
  const ready = source !== null || value.trim() !== "";

  const clear = () => {
    write.reset();
    setValue("");
    setSource(null);
  };

  const close = (next: boolean) => {
    if (write.isPending) return;
    if (!next) clear();
    onOpenChange(next);
  };

  const confirm = () => {
    if (!ready || write.isPending) return;
    write
      .mutateAsync(input(keyValueOf(value, source)))
      .then(() => {
        clear();
        onOpenChange(false);
      })
      .catch(() => undefined);
  };

  // Something new: the last refusal was about the old one.
  const forget = () => {
    if (write.isError) write.reset();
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
            // React carries a submit through a portal to the form behind it
            // (the key form a dialog opens over): it ends here.
            event.stopPropagation();
            confirm();
          }}
        >
          <KeyValueField
            value={value}
            onValueChange={(next) => {
              forget();
              setValue(next);
            }}
            disabled={write.isPending}
            problem={problem?.message ?? null}
            showHint={source === null}
            renderField={(field) => (
              <KeySourceField
                vaultId={vaultId}
                host={host}
                picked={source}
                onPickedChange={(next) => {
                  forget();
                  setSource(next);
                }}
                disabled={write.isPending}
              >
                {field}
              </KeySourceField>
            )}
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
            disabled={!ready}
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
