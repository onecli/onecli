"use client";

import { useId } from "react";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";

export interface TextFieldProps extends Omit<
  React.ComponentProps<typeof Input>,
  "id" | "onChange" | "value"
> {
  label: string;
  value: string;
  onValueChange: (value: string) => void;
  /** A line under the field that says what goes in it. */
  hint?: string;
  /** What is wrong with the value, shown in place of nothing. */
  problem?: string | null;
  /** Says "optional" beside the label. */
  optional?: boolean;
}

/** One labelled text field of a form, with its hint and its problem. */
export const TextField = ({
  label,
  value,
  onValueChange,
  hint,
  problem,
  optional = false,
  ...props
}: TextFieldProps) => {
  const fieldId = useId();
  const hintId = useId();
  const errorId = useId();
  const described =
    [hint ? hintId : null, problem ? errorId : null]
      .filter((id) => id !== null)
      .join(" ") || undefined;

  return (
    <div className="flex flex-col gap-2">
      <Label htmlFor={fieldId}>
        {label}
        {optional ? (
          <span className="text-muted-foreground font-normal">optional</span>
        ) : null}
      </Label>
      <Input
        id={fieldId}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
        autoComplete="off"
        spellCheck={false}
        aria-invalid={problem ? true : undefined}
        aria-describedby={described}
        {...props}
      />
      {hint ? (
        <p id={hintId} className="text-muted-foreground text-xs">
          {hint}
        </p>
      ) : null}
      {problem ? (
        <p id={errorId} role="alert" className="text-destructive text-sm">
          {problem}
        </p>
      ) : null}
    </div>
  );
};
