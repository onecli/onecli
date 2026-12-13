"use client";

import { useId } from "react";
import { Checkbox } from "@onecli/ui/components/checkbox";
import { Label } from "@onecli/ui/components/label";

export interface CheckboxRowProps {
  label: React.ReactNode;
  /** One quieter line under the label: what ticking it does. */
  line: React.ReactNode;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  disabled?: boolean;
}

/** A checkbox with its label and one line under it, in a form or dialog. */
export const CheckboxRow = ({
  label,
  line,
  checked,
  onCheckedChange,
  disabled,
}: CheckboxRowProps) => {
  const id = useId();
  const lineId = useId();
  return (
    // The space between the box and its words is the label's own padding,
    // so a click anywhere from the box to the end of the label ticks it.
    <div className="flex items-start">
      <Checkbox
        id={id}
        checked={checked}
        disabled={disabled}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        aria-describedby={lineId}
        className="mt-0.5"
      />
      <div className="flex min-w-0 flex-col gap-0.5">
        <Label htmlFor={id} className="pl-3 leading-snug wrap-anywhere">
          {label}
        </Label>
        <p id={lineId} className="text-muted-foreground pl-3 text-xs">
          {line}
        </p>
      </div>
    </div>
  );
};
