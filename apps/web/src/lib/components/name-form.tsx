"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { cn } from "@onecli/ui/lib/utils";
import { RequestIdLine } from "@/lib/components/request-id-line";

/** Why a call was refused, shown under the field. */
export interface NameFormProblem {
  message: string;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
}

/** A better name than the one typed, said under the field. */
export interface NameFormSuggestion {
  /** Why: "There is already a vault named Engineering." */
  message: string;
  /** The name offered instead, put in the field by its button. */
  name: string;
}

export interface NameFormProps {
  /** What the field starts with: empty for a new thing. */
  initialName?: string;
  /** The name's own rule, checked before anything is sent: a sentence, or
   *  null when the name may be sent. */
  nameProblem: (name: string) => string | null;
  /** The rule in words, under the field. */
  hint?: string;
  placeholder?: string;
  submitLabel: string;
  /** The submit button's text while the call runs: "Creating…". */
  pendingLabel: string;
  submitVariant?: React.ComponentProps<typeof Button>["variant"];
  pending: boolean;
  /** Why the last call was refused, shown under the field. */
  problem: NameFormProblem | null;
  /** Called with the trimmed name, only when it passes the name rule. */
  onSubmit: (name: string) => void;
  /** The person changed the name: the last refusal no longer applies. */
  onEdit: () => void;
  onCancel: () => void;
  /** Drawn beside the label and the field, as tall as the two together,
   *  following the name typed (a vault's tile). */
  tile?: (name: string) => React.ReactNode;
  /** `initialName` is a suggestion for a new thing, not the name being
   *  changed: it may be saved as it is, and a new suggestion replaces it
   *  while the field still holds it. */
  suggested?: boolean;
  /** A name to offer in place of the one typed (one already taken), or
   *  null when the typed one is fine. The typed one may still be sent. */
  suggest?: (name: string) => NameFormSuggestion | null;
}

/**
 * The one field of "New vault", "Rename vault" and "Rename service". It sits
 * inside a dialog's content, which is mounted only while open, so each
 * opening starts from `initialName` again. A rename (a starting name) has
 * the name selected and cannot be saved unchanged.
 */
export const NameForm = ({
  initialName = "",
  nameProblem,
  hint,
  placeholder,
  submitLabel,
  pendingLabel,
  submitVariant,
  pending,
  problem,
  onSubmit,
  onEdit,
  onCancel,
  tile,
  suggested = false,
  suggest,
}: NameFormProps) => {
  const [name, setName] = useState(initialName);
  const [invalid, setInvalid] = useState<string | null>(null);
  const selectedOnce = useRef(false);
  const field = useRef<HTMLInputElement>(null);
  // A suggestion can change after the form opens (the names it is chosen
  // from were still loading). While the field still holds the last one,
  // the new one replaces it, selected as the first was. A name the person
  // typed stays.
  const [shown, setShown] = useState(initialName);
  const [followed, setFollowed] = useState(0);
  if (suggested && initialName !== shown) {
    setShown(initialName);
    if (name === shown) {
      setName(initialName);
      setFollowed((n) => n + 1);
    }
  }
  useEffect(() => {
    const input = field.current;
    if (followed > 0 && input && document.activeElement === input) {
      input.select();
    }
  }, [followed]);
  const fieldId = useId();
  const hintId = useId();
  const errorId = useId();
  const offerId = useId();
  const error = invalid ?? problem?.message ?? null;
  const offer = error || !suggest ? null : suggest(name);
  const unchanged =
    !suggested && initialName !== "" && name.trim() === initialName;
  const describedBy =
    [hint ? hintId : null, error ? errorId : null, offer ? offerId : null]
      .filter(Boolean)
      .join(" ") || undefined;

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        const found = nameProblem(name);
        setInvalid(found);
        if (!found) onSubmit(name.trim());
      }}
    >
      {/* With a tile, a grid: the tile on the left, spanning the label
          and the field. Anything said under the field stays in its
          column. */}
      <div
        className={
          tile
            ? "grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2"
            : "flex flex-col gap-2"
        }
      >
        {tile ? (
          <div className="row-span-2 self-end">{tile(name.trim())}</div>
        ) : null}
        <Label htmlFor={fieldId}>Name</Label>
        <Input
          ref={field}
          id={fieldId}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setInvalid(null);
            if (problem) onEdit();
          }}
          placeholder={placeholder}
          autoComplete="off"
          autoFocus
          onFocus={(event) => {
            // A suggestion is selected once, as the dialog opens: after
            // that the name is the person's own, and coming back to the
            // field must not put it all under the next key.
            if (!initialName || (suggested && selectedOnce.current)) return;
            selectedOnce.current = true;
            event.currentTarget.select();
          }}
          disabled={pending}
          aria-invalid={error ? true : undefined}
          aria-describedby={describedBy}
        />
        {hint ? (
          <p
            id={hintId}
            className={cn(
              "text-muted-foreground text-xs",
              tile && "col-start-2",
            )}
          >
            {hint}
          </p>
        ) : null}
        {error ? (
          <p
            id={errorId}
            role="alert"
            className={cn("text-destructive text-sm", tile && "col-start-2")}
          >
            {error}
            <RequestIdLine requestId={invalid ? null : problem?.requestId} />
          </p>
        ) : null}
        {offer ? (
          <p
            id={offerId}
            className={cn(
              "text-muted-foreground text-sm",
              tile && "col-start-2",
            )}
          >
            {offer.message}{" "}
            <button
              type="button"
              disabled={pending}
              onClick={() => {
                setName(offer.name);
                if (problem) onEdit();
                field.current?.focus();
              }}
              className="text-foreground focus-visible:ring-ring underline underline-offset-2 outline-none focus-visible:ring-2"
            >
              Use {offer.name}
            </button>
          </p>
        ) : null}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={onCancel}
          disabled={pending}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          variant={submitVariant}
          loading={pending}
          disabled={name.trim().length === 0 || unchanged}
        >
          {pending ? pendingLabel : submitLabel}
        </Button>
      </DialogFooter>
    </form>
  );
};
