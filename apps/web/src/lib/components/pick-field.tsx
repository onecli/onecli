"use client";

import { useId } from "react";
import { Label } from "@onecli/ui/components/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@onecli/ui/components/select";

export interface Choice {
  id: string;
  label: string;
}

export interface PickFieldProps {
  /** The field's word, beside the choice. */
  label: string;
  choices: readonly Choice[];
  /** The picked id. Empty: nothing is picked yet, and `placeholder` shows. */
  value: string;
  onChange: (id: string) => void;
  placeholder?: string;
  /** Why the form cannot go on without a pick, under the field. */
  problem?: string | null;
  disabled?: boolean;
}

/**
 * Pick one of a list, in one short row: the word, then a menu. Nothing is
 * picked until the person picks, unless `value` names one.
 */
export const PickField = ({
  label,
  choices,
  value,
  onChange,
  placeholder,
  problem = null,
  disabled = false,
}: PickFieldProps) => {
  const id = useId();
  const problemId = useId();
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
        <Label htmlFor={id}>{label}</Label>
        <Select value={value} onValueChange={onChange} disabled={disabled}>
          <SelectTrigger
            id={id}
            className="w-full max-sm:data-[size=default]:h-11 sm:w-56"
            aria-invalid={problem !== null}
            aria-describedby={problem ? problemId : undefined}
          >
            <SelectValue placeholder={placeholder} />
          </SelectTrigger>
          <SelectContent>
            {choices.map((choice) => (
              <SelectItem key={choice.id} value={choice.id}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      {problem ? (
        <p id={problemId} role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      ) : null}
    </div>
  );
};
