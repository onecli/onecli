"use client";

import Link from "next/link";
import { Button } from "@onecli/ui/components/button";
import { useConnectSession } from "@/hooks/use-connect-session";
import { sessionPath } from "@/lib/navigation";
import { isNotOver } from "@/lib/screens/sessions/session-words";
import { offeredService, type AskingSession } from "./asking-session";
import { CLOSE_AND_TELL } from "./connect-words";
import { LetSessionUse } from "./let-session-use";
import { LetSessionUseSkeleton } from "./let-session-use-skeleton";
import { SessionHas } from "./session-has";

export interface SessionOfferProps {
  /** What was connected: "Linear", or a key's name. */
  name: string;
  vaultId: string;
  /** The vault's organization, when the page knows it. */
  orgId?: string;
  session: AskingSession;
}

/**
 * The end of a connect for the agent session that asked for it. A service
 * added to a vault is in no session that has started already, so the
 * connect alone leaves the agent without it. This says so, and one button
 * lets the session use it: the person's click, never the link or the page
 * by itself.
 *
 * The session `onecli exec` shares after a sign-in is the exception: the
 * CLI gives it what its vault gained, within seconds. The page cannot tell
 * it from the others and offers the same, which adds nothing twice.
 *
 * A session that is over, is not in this vault or cannot be read is not
 * mentioned, and neither is an account that is not what the page says: the
 * page ends as it does for a link that names no session.
 */
export const SessionOffer = ({
  name,
  vaultId,
  orgId,
  session,
}: SessionOfferProps) => {
  const { may } = session;
  // The page names the accounts itself: the ones it was given, or the one a
  // sign-in chose again. Which one this is stays to be said when the session
  // has one of several.
  const said = "services" in may || may.said === true;
  const asked = useConnectSession({
    vaultId,
    orgId,
    sessionId: session.id,
    named: "named" in may ? may.named : null,
  });

  if (asked.isPending)
    return (
      <LetSessionUseSkeleton
        nothing={
          "named" in may ? may.nothing : (may.services[0]?.nothing ?? null)
        }
        account={!said}
      />
    );

  const target = asked.data?.target ?? null;
  const account = asked.data?.account ?? null;
  const services =
    "services" in may
      ? may.services
      : account === null
        ? []
        : [offeredService(account, name)];
  const [only, ...others] = services;
  if (target === null || !isNotOver(target.session) || only === undefined)
    return (
      <p className="text-muted-foreground text-sm text-balance">
        {CLOSE_AND_TELL}
      </p>
    );

  const has = new Set(target.session.services.map((service) => service.id));
  const its = services.filter((service) => has.has(service.id));
  // Of several it has, one that works says more than one that does not.
  const best = its.find((service) => service.nothing === null) ?? its[0];
  if (best)
    return (
      <SessionHas
        name={name}
        session={target.session}
        service={
          its.length > 1 || (said && services.length === 1)
            ? { ...best, account: null }
            : best
        }
      />
    );

  // Which account the agent gets is the person's to say: the session's page
  // lists them by name.
  if (others.length > 0)
    return (
      <div className="flex flex-col items-center gap-3">
        <p className="text-muted-foreground text-sm text-balance wrap-anywhere">
          This vault has more than one {name}. Choose which one{" "}
          <span translate="no">{target.session.name}</span> can use.
        </p>
        <Button asChild variant="outline">
          <Link
            href={sessionPath(target.orgId, target.vaultId, target.sessionId)}
          >
            Open the session
          </Link>
        </Button>
      </div>
    );

  return (
    <LetSessionUse
      name={name}
      target={target}
      service={said ? { ...only, account: null } : only}
    />
  );
};
