import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";
import { RowName } from "@/lib/components/row-name";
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
}

/**
 * A session in a list's row (`RowName`, as a service's): the picture of
 * what started it, its name, and on the line under, which agent it says
 * it is and where it runs. A long name wraps to two lines. The name and
 * the line are an agent's own words: always drawn as text.
 */
export const SessionName = ({
  session,
  href,
  inPlace = false,
}: SessionNameProps) => {
  const line = sessionLine(session);
  return (
    <RowName
      name={session.name}
      href={href}
      inPlace={inPlace}
      lines={2}
      tile={
        // Above the name's reach: the picture says who started the
        // session on its own hover.
        <SessionTile
          startedBy={session.startedBy}
          className="relative z-1 hidden sm:flex"
        />
      }
    >
      {line ? (
        <span className="text-muted-foreground truncate text-xs">{line}</span>
      ) : null}
    </RowName>
  );
};
