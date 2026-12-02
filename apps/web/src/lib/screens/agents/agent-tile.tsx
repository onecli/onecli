import Image from "next/image";
import { Bot } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import type { ConnectedAgent } from "@/lib/api/v2-agents";
import { agentKind } from "./agent-words";

export interface AgentTileProps {
  kind: ConnectedAgent["kind"];
  /** Its size. Unset: the size of a list row's tile. */
  className?: string;
}

/**
 * An agent's square: the mark of the agent it says it is (Claude Code,
 * Codex, ...), or a robot on the brand wash for one that did not say.
 * Square, as every corner is. The name always stands beside it, so the
 * tile says nothing to a screen reader.
 */
export const AgentTile = ({ kind, className }: AgentTileProps) => {
  const known = agentKind(kind);
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-none",
        !known && "bg-brand-wash text-brand-ink",
        className,
      )}
    >
      {known ? (
        <Image
          src={known.icon}
          alt=""
          width={48}
          height={48}
          className="size-full"
        />
      ) : (
        <Bot className="size-3/5" />
      )}
    </span>
  );
};
