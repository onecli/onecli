"use client";

import { useId } from "react";
import { Button } from "@onecli/ui/components/button";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";

export interface CodeEntryFormProps {
  /** The field's label: whose code to type. */
  label: string;
  code: string;
  onCodeChange: (code: string) => void;
  onSubmit: (event: React.FormEvent<HTMLFormElement>) => void;
  /** Why the last code was refused, under the field. Null: it was not. */
  problem: string | null;
  pending: boolean;
  /** Too many wrong codes: nothing more is sent until the wait is over. */
  locked: boolean;
}

/**
 * A code an agent shows its person, typed: the field, and Continue. The
 * form that holds it sends the code and says why one was refused.
 */
export const CodeEntryForm = ({
  label,
  code,
  onCodeChange,
  onSubmit,
  problem,
  pending,
  locked,
}: CodeEntryFormProps) => {
  const fieldId = useId();
  const errorId = useId();
  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-4 p-5">
      <div className="flex flex-col gap-2">
        <Label htmlFor={fieldId}>{label}</Label>
        <Input
          id={fieldId}
          value={code}
          onChange={(event) => onCodeChange(event.target.value)}
          placeholder="KTRM-DQWX"
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={32}
          aria-invalid={problem !== null}
          aria-describedby={problem !== null ? errorId : undefined}
          className="h-11 font-mono text-base tracking-widest uppercase"
        />
        {problem !== null ? (
          <p id={errorId} role="alert" className="text-sm text-destructive">
            {problem}
          </p>
        ) : null}
      </div>
      <Button
        className="self-end max-sm:h-11 max-sm:w-full"
        type="submit"
        loading={pending}
        disabled={code.trim() === "" || locked}
      >
        {pending ? "Checking…" : "Continue"}
      </Button>
    </form>
  );
};
