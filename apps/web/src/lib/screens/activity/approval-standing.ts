import type { V2Approval } from "@/lib/api/v2-approvals";

/**
 * How a waiting request stands, in the person's words. The approve page's
 * card, the bell and the Activity page's waiting box say the same thing.
 */

/** In place of Deny and Approve: the request was approved and OneCLI is
 *  sending it, so it can no longer be answered. */
export const SENDING_NOW = "Approved. OneCLI is sending it now.";

/** The same line once the send is over and the row only keeps its place
 *  (`WaitingRequestList`): however the send ended, a person approved it. */
export const APPROVED = "Approved.";

/** The last approval sent nothing, and the request waits again. */
export const COULD_NOT_REACH =
  "The last approval could not reach the service, so nothing was sent. Approve to try again.";

/** Approved and on its way: no answer is offered any more. */
export const isSending = (approval: Pick<V2Approval, "state">): boolean =>
  approval.state === "sending";

/** The line to draw over a request's answers, or null for none. */
export const sendFailureWords = (
  approval: Pick<V2Approval, "sendFailure">,
): string | null =>
  approval.sendFailure === "unreachable" ? COULD_NOT_REACH : null;
