"use client";

import { useId } from "react";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";

export interface NameFieldProps {
  value: string;
  onChange: (value: string) => void;
  maxLength: number;
  /** An example of a name, shown while the field is empty. */
  placeholder: string;
  /** Why the API refused this name. Drawn under the field. */
  problem: string | null;
}

/**
 * "Name", the first field of a dialog that makes something: it takes the
 * keyboard when the dialog opens, and a refusal about the name is said
 * under it.
 */
export const NameField = ({
  value,
  onChange,
  maxLength,
  placeholder,
  problem,
}: NameFieldProps) => {
  const id = useId();
  const errorId = useId();
  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={id}>Name</Label>
      <Input
        id={id}
        value={value}
        maxLength={maxLength}
        onChange={(event) => onChange(event.target.value)}
        placeholder={placeholder}
        autoComplete="off"
        autoFocus
        aria-invalid={problem ? true : undefined}
        aria-describedby={problem ? errorId : undefined}
      />
      {problem ? (
        <p id={errorId} role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      ) : null}
    </div>
  );
};
