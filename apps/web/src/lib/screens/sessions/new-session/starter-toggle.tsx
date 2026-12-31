"use client";

import { useId } from "react";
import {
  ToggleGroup,
  ToggleGroupItem,
} from "@onecli/ui/components/toggle-group";
import type { SandboxStarter } from "./sandbox-prompts";

const STARTERS: readonly {
  value: SandboxStarter;
  label: string;
  line: string;
}[] = [
  {
    value: "agent",
    label: "My coding agent",
    line: "Claude Code or Codex creates them, signed in as you. No key.",
  },
  {
    value: "server",
    label: "A server or CI",
    line: "Your app or CI job creates them, with its own auth key.",
  },
];

export interface StarterToggleProps {
  /** "sandboxes", or "containers" for Docker. */
  boxes: string;
  value: SandboxStarter;
  onChange: (next: SandboxStarter) => void;
}

/**
 * "Who creates the sandboxes?": the choice that decides the credential.
 * The chosen one's line shows under the choices, so nothing waits on a
 * hover and a touch screen reads it too. A screen reader hears each
 * choice's line as its description.
 */
export const StarterToggle = ({
  boxes,
  value,
  onChange,
}: StarterToggleProps) => {
  const labelId = useId();
  const lineId = useId();
  const chosen = STARTERS.find((starter) => starter.value === value);
  return (
    <div className="flex flex-col gap-2">
      <span id={labelId} className="text-sm font-medium">
        Who creates the {boxes}?
      </span>
      <ToggleGroup
        type="single"
        variant="segmented"
        aria-labelledby={labelId}
        value={value}
        onValueChange={(next) => {
          const starter = STARTERS.find((s) => s.value === next);
          if (starter) onChange(starter.value);
        }}
        className="w-full"
      >
        {STARTERS.map((starter) => (
          <ToggleGroupItem
            key={starter.value}
            value={starter.value}
            aria-describedby={`${lineId}-${starter.value}`}
            className="flex-1"
          >
            {starter.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {/* Seen, not heard: each choice's description says it already. */}
      <p
        key={value}
        aria-hidden="true"
        className="text-muted-foreground panel-enter text-[13px]"
      >
        {chosen?.line}
      </p>
      {STARTERS.map((starter) => (
        <span key={starter.value} id={`${lineId}-${starter.value}`} hidden>
          {starter.line}
        </span>
      ))}
    </div>
  );
};
