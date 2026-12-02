"use client";

import { useId } from "react";
import { Checkbox } from "@onecli/ui/components/checkbox";
import { Label } from "@onecli/ui/components/label";

export interface PermissionRowProps {
  label: string;
  /** One line under the label: what a key with this may do. */
  line: string;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}

/** One permission of a new key: a checkbox, its name and one line. */
export const PermissionRow = ({
  label,
  line,
  checked,
  onCheckedChange,
}: PermissionRowProps) => {
  const id = useId();
  const lineId = useId();
  return (
    <div className="flex items-start gap-3">
      <Checkbox
        id={id}
        checked={checked}
        onCheckedChange={(next) => onCheckedChange(next === true)}
        aria-describedby={lineId}
        className="mt-0.5"
      />
      <div className="flex flex-col gap-0.5">
        <Label htmlFor={id}>{label}</Label>
        <p id={lineId} className="text-muted-foreground text-xs">
          {line}
        </p>
      </div>
    </div>
  );
};
