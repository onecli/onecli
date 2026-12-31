import { Bot } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import type { SessionStarter } from "@/lib/api/v2-agent-sessions";
import { PersonInitials } from "@/lib/components/person-initials";
import { pictureProps } from "@/lib/components/picture-props";
import { PictureTip } from "@/lib/components/picture-tip";
import { MachineTile } from "@/lib/screens/machines/machine-tile";
import { starterLabel } from "./session-words";

export interface SessionTileProps {
  /** Who started the session: its picture is theirs. `null`: the session is
   *  gone, and who started it with it. */
  startedBy: SessionStarter | null;
  /** Its size. Unset: the size of a list row's tile. */
  className?: string;
}

/**
 * A session's picture. A session has none of its own: it shows the picture
 * of what started it. A machine: the machine's image. A person (in the
 * dashboard, with their key, from their signed-in device, or by approving
 * the agent's request): their initials. Neither known (the account is
 * gone, or the session itself): a robot on the brand wash. The name beside
 * it is the session's, so the picture says who started it in words too: to
 * a screen reader, and on hover.
 */
export const SessionTile = ({ startedBy, className }: SessionTileProps) => {
  const label = `Started by: ${startedBy ? starterLabel(startedBy) : "not known"}`;
  if (startedBy?.identity?.kind === "machine")
    return (
      <MachineTile
        id={startedBy.identity.id}
        label={label}
        className={className}
      />
    );
  if (startedBy?.person)
    return (
      <PersonInitials
        name={startedBy.person}
        label={label}
        className={className}
      />
    );
  return (
    <PictureTip label={label}>
      <span
        {...pictureProps(label)}
        className={cn(
          "bg-brand-wash text-brand-ink flex size-8 shrink-0 items-center justify-center overflow-hidden rounded-none",
          className,
        )}
      >
        <Bot className="size-3/5" />
      </span>
    </PictureTip>
  );
};
