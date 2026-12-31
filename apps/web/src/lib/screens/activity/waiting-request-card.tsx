"use client";

import Link from "next/link";
import { useApps } from "@/hooks/use-apps";
import type { useDecideV2Approval } from "@/hooks/use-v2-approvals";
import type { V2Approval } from "@/lib/api/v2-approvals";
import { approvePath } from "@/lib/navigation";
import {
  bareHost,
  requestProvider,
  requestWords,
  shortId,
  waitedAgo,
} from "./activity-words";
import { ApprovalCommand } from "./approval-command";
import { sendFailureWords } from "./approval-standing";
import {
  approveCommandWords,
  COULD_NOT_KEEP,
  hasCommand,
} from "./command-words";
import { MethodWord } from "./method-word";
import { readRequest } from "./request-reading";
import { RequestTile } from "./request-tile";
import { TimeLeft } from "./time-left";
import { readsAsTime } from "./time-left-words";
import { WaitingRequestAnswers } from "./waiting-request-answers";

export interface WaitingRequestCardProps {
  approval: V2Approval;
  /** It was answered, or its time ran out, while its row keeps its place
   *  (`WaitingRequestList`): it says so in place of the time it has left,
   *  and its buttons take no press. */
  over: boolean;
  /** The shared answer mutation: one answer at a time. */
  decide: ReturnType<typeof useDecideV2Approval>;
  /** The vault this one waits on, said where the list holds more than one
   *  vault's requests. Null: the list is one vault's, or the names are
   *  still being read. */
  vaultName: string | null;
  /** Another agent session with a request here has the same name: the
   *  start of this one's id tells the two apart. */
  sharesName: boolean;
}

/**
 * One request waiting on the person, in the bell and in the waiting box:
 * the app it goes to, what it does and where, how long is left, what it
 * makes, which agent asks, then the answers. A request with no name of its
 * own to show has its line (method, host and path) there instead, so no
 * row leaves out where its request goes. See details opens the page that
 * shows all of it (`/approve/…`), in a tab of its own, since that page
 * ends with "You can close this tab".
 *
 * Its list's own width gives it its shape (`WaitingRequestList` is the
 * container): the answers under the words in the bell and on a phone,
 * beside them where there is room.
 *
 * A request that came from a command shows the command: approving it is
 * offered here, and the person reads it first. One whose last approval
 * could not reach the service says so. A row that only keeps its place
 * (`over`) says nothing about trying again.
 */
export const WaitingRequestCard = ({
  approval,
  over,
  decide,
  vaultName,
  sharesName,
}: WaitingRequestCardProps) => {
  const { app, request, sessionId, sessionName, createdAt, expiresAt } =
    approval;
  const provider = requestProvider(
    approval,
    useApps({ enabled: app !== null }),
  );
  const { action, name, where } = readRequest(approval);
  // A request with a name does not show its own line, so a host with no
  // mark to know it by is said beside the action.
  const place =
    where ?? (name !== null && provider?.icon === null ? provider.name : null);

  // A row that only keeps its place offers no answer, so it does not say
  // "Approve to try again" either.
  const failure = over ? null : sendFailureWords(approval);

  const agent = sessionName ?? "Removed session";
  const who = [
    sharesName && sessionId ? `${agent} (${shortId(sessionId)})` : agent,
    vaultName,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <li className="grid grid-cols-[2rem_minmax(0,1fr)_auto] gap-x-3 px-4 py-3.5 @2xl:grid-cols-[2rem_minmax(0,1fr)_auto_auto]">
      <div className="col-start-1 row-span-2 row-start-1">
        <RequestTile provider={provider} size="md" />
      </div>
      <p
        className="col-start-2 row-start-1 self-baseline text-sm wrap-anywhere"
        title={place ? `${action} · ${place}` : action}
      >
        <span className="font-semibold">{action}</span>
        {place ? (
          <>
            {" "}
            <bdi translate="no" className="text-muted-foreground">
              {place}
            </bdi>
          </>
        ) : null}
      </p>
      <div className="col-start-3 row-start-1 self-baseline text-xs whitespace-nowrap @2xl:row-end-3 @2xl:self-center @2xl:pl-3">
        {over ? (
          <span className="text-muted-foreground">No longer waiting</span>
        ) : readsAsTime(expiresAt) ? (
          <TimeLeft expiresAt={expiresAt} createdAt={createdAt} />
        ) : createdAt ? (
          <time dateTime={createdAt} className="text-muted-foreground">
            {waitedAgo(createdAt)}
          </time>
        ) : null}
      </div>
      <div className="col-start-2 col-end-4 row-start-2 min-w-0 @2xl:col-end-3">
        {name ? (
          <p
            translate="no"
            dir="auto"
            className="mt-0.5 line-clamp-3 text-sm wrap-anywhere"
            title={name}
          >
            {name}
          </p>
        ) : (
          <p
            translate="no"
            className="text-muted-foreground mt-0.5 truncate font-mono text-xs leading-5"
            title={requestWords(request)}
          >
            <MethodWord method={request.method} /> {bareHost(request.host)}
            {request.path}
          </p>
        )}
        <p
          className="text-muted-foreground mt-1 truncate text-xs"
          title={sessionId ? `${who} · agent session ${sessionId}` : who}
        >
          {who}
        </p>
        {hasCommand(approval) ? (
          <ApprovalCommand command={approval.command} className="mt-2" />
        ) : null}
        {approval.commandOnly ? (
          <>
            <p className="mt-2 text-xs">{COULD_NOT_KEEP}</p>
            <p className="text-muted-foreground mt-1 text-xs">
              {approveCommandWords(approval)}
            </p>
          </>
        ) : null}
        {failure !== null ? (
          <p role="status" className="text-destructive mt-2 text-xs">
            {failure}
          </p>
        ) : null}
      </div>
      {/* As high with a line of words as with its buttons, so an answer
          does not move the rows under it. In a list too narrow for all of
          them beside the mark, they start under it. */}
      <div className="col-start-1 col-end-[-1] row-start-3 mt-2.5 flex min-h-7 flex-wrap items-center justify-end gap-2 @min-[21rem]:col-start-2 @2xl:col-start-4 @2xl:row-start-1 @2xl:row-end-3 @2xl:mt-0 @2xl:self-center @2xl:pl-1 pointer-coarse:min-h-11">
        {sessionId ? (
          <Link
            href={approvePath(approval.vaultId, sessionId, approval.id)}
            target="_blank"
            // A new tab loads the page whole: nothing fetched here is used.
            prefetch={false}
            className="text-brand-ink mr-auto inline-flex items-center text-[13px] font-medium whitespace-nowrap hover:underline @2xl:mr-2 pointer-coarse:min-h-11"
          >
            See details
            <span className="sr-only"> (opens in a new tab)</span>
          </Link>
        ) : null}
        <WaitingRequestAnswers
          approval={approval}
          over={over}
          decide={decide}
        />
      </div>
    </li>
  );
};
