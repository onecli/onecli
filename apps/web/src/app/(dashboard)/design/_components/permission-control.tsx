"use client";

import { Ban, Check, Hand } from "lucide-react";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { cn } from "@onecli/ui/lib/utils";

export type PermissionLevel = "allow" | "ask" | "never";

// Selected styles key on aria-checked, not data-state: the tooltip trigger
// wrapping each item writes its own data-state (closed) over the toggle's.
const LEVELS = [
  {
    value: "allow",
    label: "Always allow",
    Icon: Check,
    on: "aria-checked:bg-allow-wash aria-checked:text-allow",
  },
  {
    value: "ask",
    label: "Needs approval",
    Icon: Hand,
    on: "aria-checked:bg-ask-wash aria-checked:text-ask-foreground",
  },
  {
    value: "never",
    label: "Never",
    Icon: Ban,
    on: "aria-checked:bg-destructive-wash aria-checked:text-destructive-foreground",
  },
] as const satisfies readonly {
  value: PermissionLevel;
  label: string;
  Icon: typeof Check;
  on: string;
}[];

const isLevel = (value: string): value is PermissionLevel =>
  LEVELS.some((level) => level.value === value);

export interface PermissionControlProps {
  /** What the control is for, read by screen readers: the tool's name. */
  label: string;
  value: PermissionLevel;
  onValueChange?: (value: PermissionLevel) => void;
  disabled?: boolean;
  /** Show the words beside the icons (item-wide control for a key). */
  showLabels?: boolean;
  className?: string;
}

/**
 * "What agents may do" for one tool or one key: Always allow, Needs
 * approval, Never. Each value has an icon and a label (in a tooltip when
 * the words are hidden), so colour is never the only sign. Built on the
 * registry toggle group, joined (spacing 0).
 */
export const PermissionControl = ({
  label,
  value,
  onValueChange,
  disabled = false,
  showLabels = false,
  className,
}: PermissionControlProps) => (
  <ToggleGroup
    type="single"
    variant="outline"
    size="sm"
    spacing={0}
    value={value}
    // Radix sends "" when the selected item is pressed again: keep the value.
    onValueChange={(next) => {
      if (isLevel(next)) onValueChange?.(next);
    }}
    disabled={disabled}
    aria-label={label}
    className={cn("bg-card", className)}
  >
    {LEVELS.map(({ value: level, label: levelLabel, Icon, on }) => (
      <Tooltip key={level}>
        <TooltipTrigger asChild>
          <ToggleGroupItem
            value={level}
            aria-label={levelLabel}
            className={cn("text-muted-foreground", on)}
          >
            <Icon />
            {showLabels ? levelLabel : null}
          </ToggleGroupItem>
        </TooltipTrigger>
        <TooltipContent>{levelLabel}</TooltipContent>
      </Tooltip>
    ))}
  </ToggleGroup>
);
