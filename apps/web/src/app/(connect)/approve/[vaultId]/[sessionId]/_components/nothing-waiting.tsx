import { Inbox } from "lucide-react";
import { PageNotice } from "@/lib/components/page-notice";
import { NOTHING_WAITING, nothingWaitingWords } from "./approve-words";
import { OpenInOnecli } from "./open-in-onecli";

export interface NothingWaitingProps {
  sessionName: string;
  /** The session's panel in the dashboard. */
  sessionHref: string;
}

/** The page with nothing waiting and nothing just answered. */
export const NothingWaiting = ({
  sessionName,
  sessionHref,
}: NothingWaitingProps) => (
  <PageNotice
    icon={Inbox}
    title={NOTHING_WAITING}
    words={nothingWaitingWords(sessionName)}
  >
    <OpenInOnecli href={sessionHref} />
  </PageNotice>
);
