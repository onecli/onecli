"use client";

import { MoreHorizontal } from "lucide-react";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import { AppMark } from "@/lib/components/app-mark";
import { COMPUTER_AGENTS, OTHER_AGENT } from "./computer-agents";

export interface AgentPickerProps {
  /** An agent's id, or `OTHER_AGENT`. */
  value: string;
  onChange: (next: string) => void;
  labelledBy: string;
}

// Compact, so the five fit on one line in the dialog.
const CHIP =
  "h-8 gap-1.5 px-2.5 text-[13px] data-[state=on]:border-brand data-[state=on]:bg-brand-wash data-[state=on]:text-foreground";

/** Which agent runs on the computer: one chip each, and Other. */
export const AgentPicker = ({
  value,
  onChange,
  labelledBy,
}: AgentPickerProps) => (
  <ToggleGroup
    type="single"
    variant="outline"
    spacing={1.5}
    aria-labelledby={labelledBy}
    value={value}
    onValueChange={(next) => {
      // A click on the chosen one would leave none chosen.
      if (next) onChange(next);
    }}
    className="flex-wrap"
  >
    {COMPUTER_AGENTS.map((agent) => (
      <ToggleGroupItem key={agent.id} value={agent.id} className={CHIP}>
        <AppMark icon={agent.kind.icon} size={16} />
        {agent.kind.label}
      </ToggleGroupItem>
    ))}
    <ToggleGroupItem value={OTHER_AGENT} className={CHIP}>
      <MoreHorizontal aria-hidden="true" />
      Other
    </ToggleGroupItem>
  </ToggleGroup>
);
