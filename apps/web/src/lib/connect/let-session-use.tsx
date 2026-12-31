"use client";

import { Button } from "@onecli/ui/components/button";
import { useLetSessionUse } from "@/hooks/use-connect-session";
import { useReadFirst } from "@/hooks/use-read-first";
import type { ConnectSession } from "@/lib/api/connect-session";
import { RequestIdLine } from "@/lib/components/request-id-line";
import type { ApproveLinkTarget } from "@/lib/dashboard/vault-link";
import { requestIdOf } from "@/lib/screens/refusals";
import { addToSessionProblem } from "@/lib/screens/sessions/session-service-words";
import {
  SAYS_IT_IS,
  startedByWords,
} from "@/lib/screens/sessions/session-words";
import { AccountName } from "./account-name";
import type { OfferedService } from "./asking-session";
import { heldBackBy } from "./connect-words";
import { SessionHas } from "./session-has";

export interface LetSessionUseProps {
  /** What was connected: "Linear", or a key's name. */
  name: string;
  target: ApproveLinkTarget & {
    session: Pick<ConnectSession, "name" | "status" | "startedBy">;
  };
  service: OfferedService;
}

/**
 * One button that lets the agent session use what was just connected, then
 * what that did. The page's title says what was connected, so this only
 * asks. First stands which account the agent would get, on a line of its
 * own unless the page has just named it: a vault can have two of one app.
 * The session's name is the agent's own word, and is said as its claim
 * before the button uses it. Under the button stands who started the
 * session, and nothing else: an address beside that name would read as
 * theirs. What would keep the agent from the service all the same is said
 * before the click, not only after it.
 *
 * The button is off for its first second on screen (`useReadFirst`): it is
 * drawn right after an app's own consent screen, where the second click of
 * a double click would land on it unread.
 */
export const LetSessionUse = ({
  name,
  target,
  service,
}: LetSessionUseProps) => {
  const letUse = useLetSessionUse(target);
  const read = useReadFirst(service.id);
  const { session } = target;

  if (letUse.isSuccess)
    return (
      <SessionHas name={name} session={session} service={service} justNow />
    );

  const held = heldBackBy(session, service);
  return (
    <div className="flex w-full flex-col items-center gap-3">
      <div className="text-muted-foreground flex flex-col gap-1 text-balance wrap-anywhere">
        {service.account !== null ? (
          <p>
            <AccountName>{service.account}</AccountName>
          </p>
        ) : null}
        <p className="text-sm">Let your agent use it too?</p>
        <p className="text-xs">
          {SAYS_IT_IS} <span translate="no">{session.name}</span>
        </p>
        {held !== null ? <p className="text-xs">{held}</p> : null}
      </div>
      <Button
        type="button"
        className="h-auto min-h-9 max-w-full py-2 whitespace-normal wrap-anywhere max-sm:min-h-11"
        loading={letUse.isPending}
        disabled={!read}
        onClick={() => {
          if (read && !letUse.isPending) letUse.mutate(service.id);
        }}
      >
        {letUse.isPending ? (
          "Adding…"
        ) : (
          <span>
            Let <span translate="no">{session.name}</span> use {name}
          </span>
        )}
      </Button>
      <p className="text-muted-foreground text-xs text-balance wrap-anywhere">
        {startedByWords(session.startedBy)}
      </p>
      {letUse.isError ? (
        <p role="alert" className="text-destructive text-sm text-balance">
          {addToSessionProblem(letUse.error)}
          <RequestIdLine requestId={requestIdOf(letUse.error)} />
        </p>
      ) : null}
    </div>
  );
};
