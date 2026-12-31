"use client";

import { cn } from "@onecli/ui/lib/utils";
import type { PermissionLevel } from "@/lib/api/v2-services";
import { LevelControl } from "./level-control";

export interface PermissionToolRowProps {
  /** The human name the API gives the tool, or its id when it has none.
   *  It is also the control's accessible name. */
  name: string;
  /** One line under the name: what the tool does. */
  description?: string;
  value: PermissionLevel | null;
  /** The level in force, before any change not saved yet. */
  saved: PermissionLevel | null;
  onValueChange: (value: PermissionLevel) => void;
  disabled?: boolean;
}

/** One tool, or one kind of request: its name, what it does, and the
 *  three-way control at the right. */
export const PermissionToolRow = ({
  name,
  description,
  value,
  saved,
  onValueChange,
  disabled = false,
}: PermissionToolRowProps) => {
  // What the tool does stays readable when no level is picked yet.
  const under = [value === null ? "Not set" : null, description]
    .filter(Boolean)
    .join(". ");
  return (
    <li
      className={cn(
        "flex items-start justify-between gap-4 py-2.5",
        disabled && "opacity-50",
      )}
    >
      <div className="min-w-0">
        <span className="text-base">{name}</span>
        {/* Wraps rather than truncates: the description is the decision
            support for a security choice, so it must be fully readable.
            `break-words` guards long unbroken tokens (host names). */}
        {under ? (
          <p className="text-muted-foreground mt-0.5 text-xs break-words">
            {under}
          </p>
        ) : null}
      </div>
      {/* Top-aligned so a wrapped description grows downward while the
          control stays anchored beside the title; -mt-1.5 optically centres
          the 32px control on the title line. */}
      <div className="-mt-1.5 shrink-0">
        <LevelControl
          label={name}
          value={value}
          saved={saved}
          onValueChange={onValueChange}
          disabled={disabled}
        />
      </div>
    </li>
  );
};
