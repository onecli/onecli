"use client";

import { useId, useState } from "react";
import { Button } from "@onecli/ui/components/button";
import { DialogFooter } from "@onecli/ui/components/dialog";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import { RequestIdLine } from "@/lib/components/request-id-line";

/** Why a call was refused, shown under the field. */
export interface NameFormProblem {
  message: string;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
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
  /** Drawn beside the field, following the name typed (a vault's tile). */
  tile?: (name: string) => React.ReactNode;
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
}: NameFormProps) => {
  const [name, setName] = useState(initialName);
  const [invalid, setInvalid] = useState<string | null>(null);
  const fieldId = useId();
  const hintId = useId();
  const errorId = useId();
  const error = invalid ?? problem?.message ?? null;
  const unchanged = initialName !== "" && name.trim() === initialName;
  const describedBy =
    [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(" ") ||
    undefined;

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
      <div className="flex items-start gap-4">
        {tile ? tile(name.trim()) : null}
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Label htmlFor={fieldId}>Name</Label>
          <Input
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
              if (initialName) event.currentTarget.select();
            }}
            disabled={pending}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
          />
          {hint ? (
            <p id={hintId} className="text-muted-foreground text-xs">
              {hint}
            </p>
          ) : null}
          {error ? (
            <p id={errorId} role="alert" className="text-destructive text-sm">
              {error}
              <RequestIdLine requestId={invalid ? null : problem?.requestId} />
            </p>
          ) : null}
        </div>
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
