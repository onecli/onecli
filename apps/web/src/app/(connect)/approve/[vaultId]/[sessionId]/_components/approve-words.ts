import {
  canFinishThisRun,
  canRunItOnce,
  COMMAND_APPROVED,
} from "@/lib/screens/activity/command-words";

/** The heading when what waits could not be read: the tab's title
 *  (`APPROVE_PREVIEW` in `lib/link-previews.ts`, which a test holds equal). */
export const PAGE_TITLE = "Approve a request";

/** The page's heading while one request waits. */
export const REQUEST_WAITING = "A request is waiting";

/** The page's heading while a request waits: which one this is, when there
 *  is more than one. "Request 1 of 2", then "Request 2 of 2". */
export const requestPosition = (at: number, of: number): string =>
  of > 1 ? `Request ${String(at)} of ${String(of)}` : REQUEST_WAITING;

/** Opens the request's own line: its method, host and path. */
export const REQUEST_DETAILS = "Request details";

/** Where a card was, when its request left with no answer from this page. */
export const NO_LONGER_WAITING =
  "That request is no longer waiting. It ran out, or someone answered it.";

/** A link to a specific request that is not in this session's queue. */
export const REQUEST_GONE = {
  title: "This request is no longer waiting",
  words: "It may have expired or someone may have answered it.",
} as const;

export const VIEW_NEXT_REQUEST = "View next request";

/** The read of waiting requests failed. */
export const COULD_NOT_CHECK = "Could not check for requests.";

/** The button that asks again, and what it says while it does. */
export const TRY_AGAIN = "Try again";
export const TRYING_AGAIN = "Trying again…";

export const NOTHING_WAITING = "Nothing is waiting";

/** One picture for a vault that is not the person's, a session that is not
 *  in it, and a lookup that failed: the page never says which. Its one
 *  button asks again, since a lookup can fail for a moment. */
export const NOT_AVAILABLE = {
  title: "This page is not available",
  words:
    "It may belong to another account. Sign in with the account that uses this vault, or ask whoever sent you the link.",
} as const;

export const SESSION_ENDED = {
  title: "This agent session has ended",
  words: "It can ask for nothing more.",
} as const;

/** The button into the dashboard. */
export const OPEN_IN_ONECLI = "Open in OneCLI";

/** What the person answered. A command is approved one of two ways:
 *  `command_approved` for a request OneCLI kept, which is not sent, and
 *  `command_approved_sent` for one that waits on its open connection,
 *  which goes out. */
export type Answer =
  | "approved"
  | "denied"
  | "command_approved"
  | "command_approved_sent";

/** The answers that approved one request, or denied it. */
type RequestAnswer = Extract<Answer, "approved" | "denied">;

/** Above the next card, right after an answer. */
export const ANSWERED_LINE: Record<Answer, string> = {
  approved: "Previous request approved.",
  denied: "Previous request denied.",
  command_approved: `${COMMAND_APPROVED}.`,
  command_approved_sent: `${COMMAND_APPROVED}.`,
};

/** The page after the last answer, when nothing else waits. */
export const ANSWER_DONE: Record<
  RequestAnswer,
  { title: string; words: string }
> = {
  approved: {
    title: "Request approved",
    words: "The call goes ahead. You can close this tab.",
  },
  denied: {
    title: "Request denied",
    words: "The call was not sent. You can close this tab.",
  },
};

/** The same page after any answer. After a command was approved it says
 *  what the agent, named by its session, can do now. */
export const answerDone = (
  answer: Answer,
  sessionName: string,
): { title: string; words: string } => {
  if (answer === "command_approved")
    return { title: COMMAND_APPROVED, words: canRunItOnce(sessionName) };
  if (answer === "command_approved_sent")
    return { title: COMMAND_APPROVED, words: canFinishThisRun(sessionName) };
  return ANSWER_DONE[answer];
};

/** Under a done state: the page keeps looking. */
export const newRequestShowsHere = (sessionName: string): string =>
  `New requests from ${sessionName} appear here.`;

/** The words of the page with nothing waiting and nothing answered. */
export const nothingWaitingWords = (sessionName: string): string =>
  `${sessionName} has no requests waiting for you. New ones appear here. A request that runs out before you answer is not sent, so ask the agent to try again.`;
