"use client";

import { ShieldAlert, Unlink } from "lucide-react";
import { ConnectMain } from "@/app/(connect)/_components/connect-main";
import { NotAvailable } from "@/app/(connect)/approve/[vaultId]/[sessionId]/_components/not-available";
import { useMcpAuthorization } from "@/hooks/use-mcp-authorization";
import { V2ApiError } from "@/lib/api/v2-client";
import { PageNotice } from "@/lib/components/page-notice";
import { PageTitle } from "@/lib/components/page-title";
import { isNotFound } from "@/lib/screens/refusals";
import { AuthorizeAnyVault } from "./authorize-any-vault";
import { AuthorizeOneVault } from "./authorize-one-vault";
import { AuthorizeSkeleton } from "./authorize-skeleton";
import { APP_NOT_CHECKED, connectTitle, REQUEST_OVER } from "./authorize-words";

export interface AuthorizePageProps {
  /** The id of the address. Only ever a question put to the API. */
  requestId: string;
}

/** The app failed its check: the API says why, and nothing can be done. */
const isNotChecked = (error: unknown): error is V2ApiError =>
  error instanceof V2ApiError && error.status === 422;

/**
 * `/authorize/<requestId>`: a chat app asked to connect to a vault and
 * sent its person here to decide. One request, explained, with Deny and
 * Approve, and nothing of the dashboard around it.
 *
 * Opening the page changes nothing. A request that is over is a dead
 * end, and so is one whose app could not be checked: neither shows a
 * button. A request that turns out to be over after an answer was
 * refused ends the same way, whatever was on screen.
 */
export const AuthorizePage = ({ requestId }: AuthorizePageProps) => {
  const request = useMcpAuthorization(requestId);

  if (isNotFound(request.error))
    return (
      <ConnectMain>
        <PageNotice icon={Unlink} {...REQUEST_OVER} />
      </ConnectMain>
    );
  if (isNotChecked(request.error))
    return (
      <ConnectMain>
        <PageNotice
          icon={ShieldAlert}
          title={APP_NOT_CHECKED}
          words={request.error.message}
        />
      </ConnectMain>
    );
  if (request.data === undefined)
    return request.isPending ? (
      <AuthorizeSkeleton />
    ) : (
      <NotAvailable
        checking={request.isFetching}
        onRetry={() => void request.refetch()}
      />
    );

  const { data } = request;
  return (
    <ConnectMain>
      <PageTitle>{connectTitle(data.app)}</PageTitle>
      {data.vaultId === null ? (
        <AuthorizeAnyVault request={data} />
      ) : (
        <AuthorizeOneVault request={data} vaultId={data.vaultId} />
      )}
    </ConnectMain>
  );
};
