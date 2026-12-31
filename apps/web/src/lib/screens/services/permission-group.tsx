"use client";

import { ChevronDown, Lock } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import type { PermissionLevel } from "@/lib/api/v2-services";
import { useFeatureGate } from "@/lib/feature-gate";
import { APPROVAL_FEATURE } from "@/lib/screens/approval-feature";
import { PermissionToolRow } from "./permission-tool-row";
import {
  LEVELS,
  LEVEL_WORDS,
  sharedLevel,
  type PermissionsDraft,
} from "./permissions-draft";
import { toolCount } from "./service-words";

export interface PermissionTool {
  id: string;
  /** The human name the API gives the tool, when it has one. */
  name?: string;
  description?: string;
}

export interface PermissionGroupProps {
  title: string;
  tools: PermissionTool[];
  draft: PermissionsDraft;
  /** What is in force, before any change not saved yet. */
  saved: PermissionsDraft;
  disabled: boolean;
  onSet: (tools: string[], level: PermissionLevel) => void;
}

/**
 * One group of an app's tools: a header with the count and a plain menu
 * that sets every tool at once, a hairline, then a row for each. The
 * menu's button says what they share, or "Mixed".
 */
export const PermissionGroup = ({
  title,
  tools,
  draft,
  saved,
  disabled,
  onSet,
}: PermissionGroupProps) => {
  const { isLocked, guard, words } = useFeatureGate();
  const ids = tools.map((tool) => tool.id);
  // Setting them all adds an approval to each that has none saved.
  const askLocked =
    isLocked(APPROVAL_FEATURE) && ids.some((id) => saved.tools[id] !== "ask");
  const shared = sharedLevel(draft, ids);
  const summary =
    shared === "mixed"
      ? "Mixed"
      : shared === null
        ? "Not set"
        : LEVEL_WORDS[shared];
  return (
    <section aria-label={title}>
      <div className="flex items-center justify-between gap-3 border-b pb-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-medium">{title}</h3>
          <span
            className="text-muted-foreground bg-muted rounded-none px-1.5 py-0.5 text-[10px] tabular-nums"
            aria-label={toolCount(tools.length)}
          >
            {tools.length}
          </span>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild disabled={disabled}>
            <Button
              variant="ghost"
              size="sm"
              className="text-muted-foreground h-7 px-2 font-normal"
              aria-label={`${title}: ${summary}. Set all`}
            >
              {summary}
              <ChevronDown className="size-3.5 opacity-60" aria-hidden="true" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {LEVELS.map((level) => {
              const locked = level === "ask" && askLocked;
              return (
                <DropdownMenuItem
                  key={level}
                  onSelect={() =>
                    locked ? guard(APPROVAL_FEATURE) : onSet(ids, level)
                  }
                >
                  Set all to {LEVEL_WORDS[level]}
                  {locked ? (
                    <>
                      <Lock className="size-3.5" aria-hidden="true" />
                      <span className="sr-only">, {words.locked}</span>
                    </>
                  ) : null}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ul className="divide-y">
        {tools.map((tool) => (
          <PermissionToolRow
            key={tool.id}
            name={tool.name ?? tool.id}
            description={tool.description}
            value={draft.tools[tool.id] ?? null}
            saved={saved.tools[tool.id] ?? null}
            disabled={disabled}
            onValueChange={(level) => onSet([tool.id], level)}
          />
        ))}
      </ul>
    </section>
  );
};
