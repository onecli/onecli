"use client";

import { useId } from "react";
import { ChevronDown } from "lucide-react";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@onecli/ui/components/collapsible";
import { Input } from "@onecli/ui/components/input";
import { Label } from "@onecli/ui/components/label";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import type { ClaimedAs } from "@/lib/api/v2-signups";
import { COMPUTER_WORDS } from "./claim-words";

export interface ClaimAdvancedProps {
  as: ClaimedAs;
  onAsChange: (as: ClaimedAs) => void;
  /** The machine's name, prefilled with the agent's. */
  name: string;
  onNameChange: (name: string) => void;
  disabled: boolean;
}

/** The longest name a machine takes. */
const NAME_MAX = 64;

/**
 * What most people leave as it is, folded: whose computer the agent runs
 * on (its own: a machine, mine: a device), and a machine's name.
 */
export const ClaimAdvanced = ({
  as,
  onAsChange,
  name,
  onNameChange,
  disabled,
}: ClaimAdvancedProps) => {
  const nameId = useId();
  return (
    <Collapsible>
      <CollapsibleTrigger
        type="button"
        className="group text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex min-h-8 items-center gap-1.5 text-sm transition-colors outline-none focus-visible:ring-[3px] motion-reduce:transition-none"
      >
        Advanced
        <ChevronDown
          aria-hidden="true"
          className="size-4 shrink-0 transition-transform group-data-[state=open]:rotate-180 motion-reduce:transition-none"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-4 pt-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <span className="text-sm font-medium">Runs on</span>
          <ToggleGroup
            type="single"
            variant="segmented"
            aria-label="Runs on"
            value={as}
            disabled={disabled}
            // Clicking the chosen one again would empty it: keep one.
            onValueChange={(next) => {
              if (next === "machine" || next === "device") onAsChange(next);
            }}
          >
            <ToggleGroupItem value="machine">
              {COMPUTER_WORDS.machine}
            </ToggleGroupItem>
            <ToggleGroupItem value="device">
              {COMPUTER_WORDS.device}
            </ToggleGroupItem>
          </ToggleGroup>
        </div>
        {as === "machine" ? (
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
            <Label htmlFor={nameId}>Machine name</Label>
            <Input
              id={nameId}
              className="w-full max-sm:h-11 sm:w-56"
              value={name}
              maxLength={NAME_MAX}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => onNameChange(event.target.value)}
              disabled={disabled}
            />
          </div>
        ) : null}
      </CollapsibleContent>
    </Collapsible>
  );
};
