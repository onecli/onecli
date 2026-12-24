import type { AgentSessionStartedBy } from "@/lib/api/v2-agent-sessions";
import type { V2Approval } from "@/lib/api/v2-approvals";
import {
  canFinishThisRun,
  canRunItOnce,
  COMMAND_APPROVED,
} from "@/lib/screens/activity/command-words";
import { starterLabel } from "@/lib/screens/sessions/session-words";

/** The heading when what waits could not be read: the tab's title
 *  (`APPROVE_PREVIEW` in `lib/link-previews.ts`, which a test holds equal). */
export const PAGE_TITLE = "Approve a request";

/** The page's heading while a request waits. */
export const REQUEST_WAITING = "A request is waiting";

/** The card's main line when the API has no words for what the call does. */
export const SEND_A_REQUEST = "Send a request";

/** Under Deny and Approve: the one thing to be sure of. */
export const ONLY_WHAT_YOU_EXPECT =
  "Approve only what you expect this agent to do.";

/** The time line once the count is spent and the request is still listed.
 *  The device's clock may be ahead: the request waits until a read says
 *  otherwise, and the card keeps its buttons. */
export const ABOUT_TO_RUN_OUT = "About to run out";

/** Where a card was, when its request left with no answer from this page. */
export const NO_LONGER_WAITING =
  "That request is no longer waiting. It ran out, or someone answered it.";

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

/** What the request does, in one line: the API's own words, else the
 *  plain ones. */
export const actionWords = (
  request: Pick<V2Approval["request"], "action">,
): string => request.action?.trim() || SEND_A_REQUEST;

/** "Says it is": the session's name is the agent's own word, and the card
 *  says so before it. */
export const SAYS_IT_IS = "Says it is";

/** "In vault Research": the vault the session runs on. */
export const inVault = (vaultName: string): string => `In vault ${vaultName}`;

/**
 * "Started by Ada Example": who started the session, as the dashboard
 * names them (`starterLabel`). The session's name is the agent's own
 * word. This is the server's: the one line of the card that says whose
 * agent asks.
 */
export const startedByWords = (startedBy: AgentSessionStartedBy): string =>
  `Started by ${
    startedBy.identity || startedBy.person
      ? starterLabel(startedBy)
      : "a removed account"
  }`;

/** Under a done state: the page keeps looking. */
export const newRequestShowsHere = (sessionName: string): string =>
  `New requests from ${sessionName} appear here.`;

/** The words of the page with nothing waiting and nothing answered. */
export const nothingWaitingWords = (sessionName: string): string =>
  `${sessionName} has no requests waiting for you. New ones appear here. A request that runs out before you answer is not sent, so ask the agent to try again.`;

/** "1 more waiting after this one", "2 more waiting after this one". Null
 *  when this one is the last. */
export const moreWaiting = (after: number): string | null =>
  after > 0 ? `${String(after)} more waiting after this one` : null;

const SECOND_MS = 1_000;

/** Whether a time the API sent reads as one. A request whose end does not
 *  is not counted down. */
export const readsAsTime = (iso: string | null): iso is string =>
  iso !== null && !Number.isNaN(Date.parse(iso));

/**
 * The whole seconds to draw for a request at `now`, counted up so the last
 * second reads "1 s left". It only draws: it never decides that a request
 * is over, which is the gateway's list to say. 0: the count is spent by
 * this device's clock. `expiresAt` reads as a time (`readsAsTime`).
 *
 * Never more than the hold's own length (`expiresAt - createdAt`, when
 * `createdAt` reads as a time): a device whose clock runs slow would
 * otherwise show more time than a request is ever held for.
 */
export const secondsLeft = (
  expiresAt: string,
  createdAt: string | null,
  now: number,
): number => {
  const at = Date.parse(expiresAt);
  const hold = readsAsTime(createdAt) ? at - Date.parse(createdAt) : 0;
  // A start at or after the end caps nothing.
  const left = hold > 0 ? Math.min(at - now, hold) : at - now;
  return Math.max(0, Math.ceil(left / SECOND_MS));
};

/** "2 min 41 s left", "41 s left", and "About to run out" for a count
 *  that is spent. */
export const timeLeftWords = (seconds: number): string => {
  if (seconds <= 0) return ABOUT_TO_RUN_OUT;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return minutes > 0
    ? `${String(minutes)} min ${String(rest)} s left`
    : `${String(rest)} s left`;
};
