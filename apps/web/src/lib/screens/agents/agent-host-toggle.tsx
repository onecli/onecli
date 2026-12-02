"use client";

import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import { AppMark } from "@/lib/components/app-mark";
import {
  AGENT_HOSTS,
  AGENT_HOST_WORDS,
  isAgentHost,
  type AgentHost,
} from "./agent-prompt";

export interface AgentHostToggleProps {
  value: AgentHost;
  onChange: (next: AgentHost) => void;
  /** The id of the words that name the choice ("Runs on"). */
  labelledBy: string;
}

/**
 * Where the new agent runs: one segmented choice, never empty, each with
 * its mark. On a phone the five fit only as marks: the names stay for
 * screen readers, and the prompt under it says the place in words.
 */
export const AgentHostToggle = ({
  value,
  onChange,
  labelledBy,
}: AgentHostToggleProps) => (
  <ToggleGroup
    type="single"
    variant="segmented"
    aria-labelledby={labelledBy}
    value={value}
    onValueChange={(next) => {
      if (isAgentHost(next)) onChange(next);
    }}
    className="w-full"
  >
    {AGENT_HOSTS.map((host) => {
      const words = AGENT_HOST_WORDS[host];
      return (
        <ToggleGroupItem key={host} value={host} className="flex-1 gap-1.5">
          <AppMark icon={words.icon} darkIcon={words.darkIcon} size={16} />
          <span className="max-sm:sr-only">{words.label}</span>
        </ToggleGroupItem>
      );
    })}
  </ToggleGroup>
);
