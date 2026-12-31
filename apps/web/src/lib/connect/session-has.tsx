import type { ConnectSession } from "@/lib/api/connect-session";
import { focusOnMount } from "@/lib/focus-on-mount";
import type { OfferedService } from "./asking-session";
import { CLOSE_AND_TELL, heldBackBy } from "./connect-words";

export interface SessionHasProps {
  /** What was connected: "Linear", or a key's name. */
  name: string;
  session: Pick<ConnectSession, "name" | "status" | "startedBy">;
  service: Pick<OfferedService, "account" | "nothing">;
  /** The person's click just did it. It is then announced, and takes the
   *  keyboard from the button that left. */
  justNow?: boolean;
}

/**
 * The session has the service: that the agent can use it, or what still
 * keeps it from it, and which account that is when the page has not said.
 * It never says the agent can when it cannot.
 */
export const SessionHas = ({
  name,
  session,
  service,
  justNow = false,
}: SessionHasProps) => {
  const held = heldBackBy(session, service);
  const now = justNow ? " now" : "";
  return (
    <p
      {...(justNow
        ? { role: "status", tabIndex: -1, ref: focusOnMount }
        : undefined)}
      className="text-muted-foreground text-sm text-balance wrap-anywhere outline-none"
    >
      <span translate="no">{session.name}</span>{" "}
      {held === null ? "can use" : "has"} {name}
      {service.account !== null ? (
        <>
          {" "}
          (<span translate="no">{service.account}</span>)
        </>
      ) : null}
      {held === null
        ? `${now}. ${CLOSE_AND_TELL}`
        : `${now}, but cannot use it yet. ${held}`}
    </p>
  );
};
