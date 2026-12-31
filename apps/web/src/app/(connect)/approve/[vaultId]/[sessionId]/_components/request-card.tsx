"use client";

import type { ApproveDecision } from "@/hooks/use-approve-page";
import { useReadFirst } from "@/hooks/use-read-first";
import { useCatalogApps } from "@/hooks/use-vault-pick";
import type { ApproveSession } from "@/lib/api/approve-link";
import type { V2Approval } from "@/lib/api/v2-approvals";
import { PageCard } from "@/lib/components/page-card";
import { requestProvider } from "@/lib/screens/activity/activity-words";
import { ApprovalCommand } from "@/lib/screens/activity/approval-command";
import { isSending } from "@/lib/screens/activity/approval-standing";
import {
  approveCommandWords,
  COULD_NOT_KEEP,
  hasCommand,
} from "@/lib/screens/activity/command-words";
import { readRequest } from "@/lib/screens/activity/request-reading";
import { RequestRows } from "@/lib/screens/activity/request-rows";
import { ONLY_A_PART, wasCut } from "@/lib/screens/activity/request-text-words";
import { CardPart } from "./card-part";
import { RequestAnswers } from "./request-answers";
import { RequestHead } from "./request-head";
import { RequestLine } from "./request-line";
import { RequestWho } from "./request-who";

export interface RequestCardProps {
  /** The vault's organization: the page's address names none. */
  orgId: string;
  approval: V2Approval;
  session: Pick<ApproveSession, "name" | "kind" | "vault" | "startedBy">;
  /** An answer is on its way, for this request or another: no second one
   *  is sent. */
  busy: boolean;
  /** The answer on its way for this request. Null: none. */
  sending: ApproveDecision | null;
  /** Why the last answer to this request did not go through. */
  refusal: string | null;
  /** Bound by the page to the request drawn here. */
  onAnswer: (decision: ApproveDecision) => void;
}

/**
 * One waiting request, explained: the app it goes to, what it does and
 * how long is left, what it makes, its rows, who asks, then Deny and
 * Approve. Each fact is said once (`readRequest`), and the card is made to
 * fit one screen, so a person reads it all before answering. Two things
 * are folded, each under a button that says so: a long text past its first
 * lines, and the request's own line when the words above explain it. It is
 * open when they do not say enough: for no known app, when the API has no
 * words for the request, and when nothing says what the request is on.
 *
 * A request that came from a command (`onecli exec`) shows the command as
 * the agent gave it, over what approving it lets through. A request OneCLI
 * could not keep (`commandOnly`) cannot be sent: a line says why.
 *
 * What was sent is read as it was sent: the request's line and each value
 * are marked `translate="no"`, so a browser that translates the page
 * leaves a host, a path, a name and an amount alone.
 *
 * Deny and Approve stay for as long as the request is on the card,
 * whatever the count says: the count is the device's clock, which can be
 * wrong, and the gateway's list is the truth. A request that is in the
 * last read still waits. One that really ran out is refused by the API,
 * and the next read takes its card away.
 *
 * There is no Always allow here: that changes a permission, and this page
 * answers one request.
 *
 * A card's Deny and Approve are off for its first second on screen, so a
 * click never answers a request the person has not read. A card can
 * appear under a click meant for something else: the command line tool
 * opens this page by itself, in front of what the person was doing, the
 * second click of a double click lands on the next request, and a request
 * can leave by itself just as the person clicks. The page gives each
 * request its own card (keyed by the request's id), so the second starts
 * with it, and the card comes in with a short rise, so a new request reads
 * as new.
 */
export const RequestCard = ({
  orgId,
  approval,
  session,
  busy,
  sending,
  refusal,
  onAnswer,
}: RequestCardProps) => {
  const read = useReadFirst(approval.id);
  const { app, request } = approval;
  const provider = requestProvider(
    approval,
    useCatalogApps(app === null ? undefined : orgId),
  );
  const { action, name, where, rows } = readRequest(approval);
  const command = hasCommand(approval) ? approval : null;
  // The app is not known yet: folded, as nearly every one ends.
  const explained =
    provider === null ||
    (provider.icon !== null &&
      Boolean(request.action?.trim()) &&
      (name !== null || where !== null));

  return (
    <PageCard
      aria-label="The request"
      className="motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-bottom-1 motion-safe:duration-200 motion-safe:ease-out"
    >
      <RequestHead
        action={action}
        where={where}
        provider={provider}
        approval={approval}
      />
      {name !== null || command !== null || rows.length > 0 ? (
        <CardPart className="flex min-w-0 flex-col gap-3">
          {name !== null ? (
            <div className="flex min-w-0 flex-col gap-1.5">
              <p
                translate="no"
                dir="auto"
                className="text-base leading-snug font-semibold wrap-anywhere"
              >
                {name}
              </p>
              {/* The gateway shows a part of a very long name: the row that
                  would say so is not drawn, so it is said here. */}
              {wasCut(name) ? (
                <p className="text-muted-foreground text-xs">{ONLY_A_PART}</p>
              ) : null}
            </div>
          ) : null}
          {command !== null ? (
            <div className="flex min-w-0 flex-col gap-2">
              <ApprovalCommand command={command.command} />
              {isSending(approval) ? null : (
                <>
                  {command.commandOnly ? <p>{COULD_NOT_KEEP}</p> : null}
                  <p className="text-muted-foreground text-xs">
                    {approveCommandWords(command)}
                  </p>
                </>
              )}
            </div>
          ) : null}
          {rows.length > 0 ? <RequestRows app={app} rows={rows} /> : null}
        </CardPart>
      ) : null}
      <RequestWho session={session} />
      <RequestLine request={request} explained={explained} />
      <RequestAnswers
        approval={approval}
        off={busy || !read}
        sending={sending}
        refusal={refusal}
        onAnswer={onAnswer}
      />
    </PageCard>
  );
};
