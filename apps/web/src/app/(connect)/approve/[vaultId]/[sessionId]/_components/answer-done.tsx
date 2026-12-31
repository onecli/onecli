import { Check, X } from "lucide-react";
import { PageNotice } from "@/lib/components/page-notice";
import { focusOnMount } from "@/lib/focus-on-mount";
import { answerDone, newRequestShowsHere, type Answer } from "./approve-words";
import { OpenInOnecli } from "./open-in-onecli";

export interface AnswerDoneProps {
  answer: Answer;
  sessionName: string;
  /** The session's panel in the dashboard. */
  sessionHref: string;
}

/**
 * The page once the last waiting request was answered: what happened, and
 * that the tab can close. The page keeps looking, and says so. It is
 * After a command was approved it says what the agent can do now. It is
 * drawn only by an answer, so the keyboard comes here: the button it
 * pressed left with its card.
 */
export const AnswerDone = ({
  answer,
  sessionName,
  sessionHref,
}: AnswerDoneProps) => (
  <div tabIndex={-1} ref={focusOnMount} className="min-w-0">
    <PageNotice
      icon={answer === "denied" ? X : Check}
      tone={answer === "denied" ? "quiet" : "done"}
      {...answerDone(answer, sessionName)}
    >
      <p className="text-muted-foreground max-w-sm text-xs text-balance wrap-anywhere">
        {newRequestShowsHere(sessionName)}
      </p>
      <OpenInOnecli href={sessionHref} />
    </PageNotice>
  </div>
);
