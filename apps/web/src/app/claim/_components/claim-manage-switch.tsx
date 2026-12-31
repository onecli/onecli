"use client";

import { useId } from "react";
import { Label } from "@onecli/ui/components/label";
import { Switch } from "@onecli/ui/components/switch";
import { MANAGE_LABEL, MANAGE_NOTE, MANAGE_USE_ONLY } from "./claim-words";

export interface ClaimManageSwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  /** The agent asked for a key that only uses: off, and it stays off. */
  useOnly: boolean;
  disabled: boolean;
}

/**
 * A device's one switch: whether the agent may manage OneCLI as the
 * person. A machine never manages, so it has none.
 */
export const ClaimManageSwitch = ({
  checked,
  onCheckedChange,
  useOnly,
  disabled,
}: ClaimManageSwitchProps) => {
  const switchId = useId();
  const noteId = useId();
  return (
    <div className="flex items-start justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-1">
        {/* The words wrap on a phone: the label's own line height is for
            one line. */}
        <Label htmlFor={switchId} className="leading-snug">
          {MANAGE_LABEL}
        </Label>
        <p id={noteId} className="text-muted-foreground text-xs">
          {useOnly ? MANAGE_USE_ONLY : MANAGE_NOTE}
        </p>
      </div>
      <Switch
        id={switchId}
        className="mt-0.5"
        checked={checked && !useOnly}
        onCheckedChange={onCheckedChange}
        disabled={useOnly || disabled}
        aria-describedby={noteId}
      />
    </div>
  );
};
