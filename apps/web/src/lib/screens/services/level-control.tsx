"use client";

import { Ban, CircleCheck, Hand, Lock } from "lucide-react";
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
import type { PermissionLevel } from "@/lib/api/v2-services";
import { useFeatureGate } from "@/lib/feature-gate";
import { APPROVAL_FEATURE } from "@/lib/screens/approval-feature";
import { LEVEL_WORDS } from "./permissions-draft";

// Selected styles key on aria-checked, not data-state: the tooltip trigger
// wrapping each item writes its own data-state (closed) over the toggle's.
const LEVELS = [
  {
    value: "allow",
    Icon: CircleCheck,
    on: "aria-checked:bg-allow-wash aria-checked:text-allow",
  },
  {
    value: "ask",
    Icon: Hand,
    on: "aria-checked:bg-blue-500/10 aria-checked:text-blue-600 dark:aria-checked:text-blue-400",
  },
  {
    value: "never",
    Icon: Ban,
    on: "aria-checked:bg-destructive-wash aria-checked:text-destructive-foreground",
  },
] as const satisfies readonly {
  value: PermissionLevel;
  Icon: typeof CircleCheck;
  on: string;
}[];

const isLevel = (value: string): value is PermissionLevel =>
  LEVELS.some((level) => level.value === value);

export interface LevelControlProps {
  /** What the control is for, read by screen readers: the tool's name. */
  label: string;
  /** null: nothing is set yet, so none of the three is selected. */
  value: PermissionLevel | null;
  /** The level in force, before any change not saved yet. A plan without
   *  approvals still offers "Needs approval" where this is it. */
  saved: PermissionLevel | null;
  onValueChange: (value: PermissionLevel) => void;
  disabled?: boolean;
  /** Show the words beside the icons (the one control of a key). On a
   *  narrow screen only the chosen level keeps its word: three do not fit. */
  showLabels?: boolean;
  className?: string;
}

/**
 * Always allow, Needs approval or Never, for one tool or one service: three
 * ghost icon buttons with no box around them, the chosen one on a tint
 * (green for allow, blue for ask, red for never). Each value has an
 * icon and a name, so colour is never the only sign. Where the plan cannot
 * add an approval, "Needs approval" carries a lock and picking it opens the
 * upgrade dialog.
 */
export const LevelControl = ({
  label,
  value,
  saved,
  onValueChange,
  disabled = false,
  showLabels = false,
  className,
}: LevelControlProps) => {
  const { isLocked, guard, words } = useFeatureGate();
  const askLocked = saved !== "ask" && isLocked(APPROVAL_FEATURE);
  return (
    <ToggleGroup
      type="single"
      size="sm"
      spacing={0.5}
      value={value ?? ""}
      // Radix sends "" when the selected item is pressed again: keep the value.
      onValueChange={(next) => {
        if (!isLevel(next)) return;
        if (next === "ask" && askLocked) guard(APPROVAL_FEATURE);
        else onValueChange(next);
      }}
      disabled={disabled}
      aria-label={label}
      className={cn("rounded-none", className)}
    >
      {LEVELS.map(({ value: level, Icon, on }) => {
        const locked = level === "ask" && askLocked;
        const name = locked
          ? `${LEVEL_WORDS[level]}, ${words.locked}`
          : LEVEL_WORDS[level];
        return (
          <Tooltip key={level}>
            <TooltipTrigger asChild>
              <ToggleGroupItem
                value={level}
                aria-label={name}
                className={cn(
                  "group/level text-muted-foreground hover:bg-muted hover:text-foreground relative size-8 rounded-md px-0 transition-colors",
                  "[&_svg]:transition-[stroke-width] aria-checked:[&_svg]:stroke-[2.5]",
                  showLabels && "w-auto px-2.5",
                  on,
                )}
              >
                <Icon aria-hidden="true" />
                {showLabels ? (
                  <span className="max-sm:hidden max-sm:group-aria-checked/level:inline">
                    {LEVEL_WORDS[level]}
                  </span>
                ) : null}
                {locked ? (
                  <Lock
                    aria-hidden="true"
                    className={
                      showLabels
                        ? "size-3"
                        : "absolute right-0.5 bottom-0.5 size-2.5"
                    }
                  />
                ) : null}
              </ToggleGroupItem>
            </TooltipTrigger>
            <TooltipContent side="top">{name}</TooltipContent>
          </Tooltip>
        );
      })}
    </ToggleGroup>
  );
};
