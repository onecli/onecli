"use client";

import { Ban } from "lucide-react";
import { useSearchParams } from "next/navigation";
import { ConnectMain } from "@/app/(connect)/_components/connect-main";
import { useApproveLink, useApproveSession } from "@/hooks/use-approve-page";
import { PageNotice } from "@/lib/components/page-notice";
import { APPROVE_REQUEST_PARAM, vaultPath } from "@/lib/navigation";
import { isNotOver } from "@/lib/screens/sessions/session-words";
import { ApproveSkeleton } from "./approve-skeleton";
import { SESSION_ENDED } from "./approve-words";
import { NotAvailable } from "./not-available";
import { OpenInOnecli } from "./open-in-onecli";
import { SessionRequests } from "./session-requests";

export interface ApprovePageProps {
  /** The ids of the address. Only ever questions put to the API. */
  vaultId: string;
  sessionId: string;
}

/**
 * `/approve/<vaultId>/<sessionId>`: the calls of one agent session that
 * the gateway holds for this person's answer, one at a time.
 *
 * The address names no organization, so the page first finds which of the
 * person's organizations holds the vault, and that the session is in it.
 * Everything after works with the ids the API answered. A vault that is
 * not the person's, a session that is not in it and a failed lookup draw
 * one picture, and none of them shows a waiting request. A vault that is
 * not the person's is never asked for one.
 *
 * `?request=<id>` is the request the person came to see. A link without
 * one starts on the oldest.
 */
export const ApprovePage = ({ vaultId, sessionId }: ApprovePageProps) => {
  const requestId = useSearchParams().get(APPROVE_REQUEST_PARAM) || null;
  const link = useApproveLink(vaultId, sessionId);
  const target = link.data ?? null;
  const session = useApproveSession(target);

  if (link.isPending) return <ApproveSkeleton />;
  if (target === null)
    return (
      <NotAvailable
        checking={link.isFetching}
        onRetry={() => void link.refetch()}
      />
    );
  if (session.data === undefined)
    return session.isPending ? (
      <ApproveSkeleton />
    ) : (
      <NotAvailable
        checking={session.isFetching}
        onRetry={() => void session.refetch()}
      />
    );
  if (!isNotOver(session.data))
    return (
      <ConnectMain>
        <PageNotice icon={Ban} {...SESSION_ENDED}>
          <OpenInOnecli
            href={vaultPath(target.orgId, target.vaultId, "sessions")}
          />
        </PageNotice>
      </ConnectMain>
    );
  return (
    <SessionRequests
      key={requestId}
      target={target}
      session={session.data}
      firstId={requestId}
    />
  );
};
