"use client";

import { useMe } from "@/hooks/use-me";
import { V2ApiError } from "@/lib/api/v2-client";
import { SectionSkeleton } from "@/lib/dashboard/shell/section-skeleton";
import { ScreenError } from "@/lib/screens/screen-error";
import { ScreenNotFound } from "@/lib/screens/screen-not-found";

export interface OrgGateProps {
  orgId: string;
  children: React.ReactNode;
}

/** A refusal that means "no such organization for you". */
const isNotYours = (error: unknown): boolean =>
  error instanceof V2ApiError && (error.status === 403 || error.status === 404);

/**
 * Draws the screens of `/o/<orgId>` only for a member of that organization.
 * `GET /v2/me` decides, never the browser: the API refuses the URL's
 * organization for a stranger, and lists it for a member. This is what a
 * person sees. Every read below is fenced by the API on its own.
 */
export const OrgGate = ({ orgId, children }: OrgGateProps) => {
  const me = useMe();

  if (me.isPending) return <SectionSkeleton label="Loading" />;
  if (me.isError) {
    if (isNotYours(me.error)) return <ScreenNotFound />;
    return (
      <ScreenError
        title="Could not load this page"
        requestId={me.error instanceof V2ApiError ? me.error.requestId : null}
        onRetry={() => void me.refetch()}
        retrying={me.isFetching}
      />
    );
  }
  if (!me.data.organizations.some((org) => org.id === orgId))
    return <ScreenNotFound />;
  return children;
};
