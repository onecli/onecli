import { Inbox } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { InPlaceLink } from "@/lib/components/in-place-link";
import { PageNotice } from "@/lib/components/page-notice";
import { REQUEST_GONE, VIEW_NEXT_REQUEST } from "./approve-words";
import { OpenInOnecli } from "./open-in-onecli";

export interface RequestGoneProps {
  /** The session's panel in the dashboard. */
  sessionHref: string;
  /** This page on the oldest request that waits. Null: none does. */
  nextHref: string | null;
}

/**
 * The page of a link to one request that no longer waits. It never puts
 * another request in its place by itself: a person who came to answer one
 * would answer the other. They ask for the next one here.
 */
export const RequestGone = ({ sessionHref, nextHref }: RequestGoneProps) => (
  <PageNotice icon={Inbox} {...REQUEST_GONE}>
    {nextHref === null ? (
      <OpenInOnecli href={sessionHref} />
    ) : (
      <Button
        asChild
        variant="outline"
        className="mt-1 max-sm:h-11 pointer-coarse:h-11"
      >
        <InPlaceLink href={nextHref}>{VIEW_NEXT_REQUEST}</InPlaceLink>
      </Button>
    )}
  </PageNotice>
);
