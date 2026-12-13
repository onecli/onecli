import Link from "next/link";
import { cn } from "@onecli/ui/lib/utils";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { InPlaceLink } from "@/lib/components/in-place-link";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { SessionTile } from "./session-tile";
import { sessionLine } from "./session-words";

export interface SessionNameProps {
  session: Pick<
    AgentSessionSummary,
    "name" | "kind" | "provider" | "runtime" | "startedBy"
  >;
  /** Where the name opens the session. */
  href: string;
  /** `href` is this page with the session's panel over it: a click opens
   *  it in place, and the page stays where it is scrolled to. */
  inPlace?: boolean;
  /** More lines under the name's own, where a list has no room for a
   *  column. */
  children?: React.ReactNode;
}

/**
 * A session in a list's row, shaped like a service's (`ServiceName`): the
 * picture of what started it, its name, and on the line under, which
 * agent it says it is and where it runs. A long name wraps to two lines,
 * its full text on hover. The picture gives way on a phone, where the
 * name needs the room more. The name and the line are an agent's own
 * words: always drawn as text.
 */
export const SessionName = ({
  session,
  href,
  inPlace = false,
  children,
}: SessionNameProps) => {
  const line = sessionLine(session);
  const NameLink = inPlace ? InPlaceLink : Link;
  return (
    <div className="flex min-w-0 items-center gap-3">
      <SessionTile startedBy={session.startedBy} className="hidden sm:flex" />
      <div className="flex min-w-0 flex-col gap-0.5 whitespace-normal">
        <NameLink
          href={href}
          className={cn(
            TEXT_LINK_CLASS,
            "line-clamp-2 min-w-0 text-sm font-medium break-words",
          )}
          title={session.name}
        >
          {session.name}
        </NameLink>
        {line ? (
          <span className="text-muted-foreground truncate text-xs">{line}</span>
        ) : null}
        {children}
      </div>
    </div>
  );
};
