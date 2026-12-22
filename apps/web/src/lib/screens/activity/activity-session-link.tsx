"use client";

import Link from "next/link";
import type { ActivityRow } from "@/lib/api/v2-activity";
import { InPlaceLink } from "@/lib/components/in-place-link";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { sessionPath } from "@/lib/navigation";
import { sessionWords } from "./activity-words";

export interface ActivitySessionLinkProps {
  orgId: string;
  row: Pick<ActivityRow, "vaultId" | "sessionId" | "sessionName">;
  /** Given where the page opens a session's panel over itself (Usage):
   *  the link moves the address in place, to this. Left out, it goes to
   *  the session's vault, with its panel open there. */
  sessionHref?: (sessionId: string) => string;
  /** Called on the click, before the move (a dialog closing first). */
  onOpen?: () => void;
}

/**
 * The session a request came from, as the log names it: a link to its
 * panel, or its words in mono when the session is gone.
 */
export const ActivitySessionLink = ({
  orgId,
  row,
  sessionHref,
  onOpen,
}: ActivitySessionLinkProps) => {
  if (row.sessionName === null)
    return (
      <span
        className="text-muted-foreground font-mono text-xs"
        title={sessionWords(row)}
      >
        {sessionWords(row)}
      </span>
    );
  const props = {
    className: TEXT_LINK_CLASS,
    title: row.sessionName,
    onClick: onOpen,
    children: row.sessionName,
  };
  return sessionHref ? (
    <InPlaceLink href={sessionHref(row.sessionId)} {...props} />
  ) : (
    <Link href={sessionPath(orgId, row.vaultId, row.sessionId)} {...props} />
  );
};
