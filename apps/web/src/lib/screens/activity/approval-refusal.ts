import type { V2ApprovalDecision } from "@/lib/api/v2-approvals";
import { V2ApiError } from "@/lib/api/v2-client";

/** What the toast says when nothing better is known. */
export const COULD_NOT_ANSWER =
  "Could not answer the request. It may have been answered already.";

/**
 * Why an answer to a waiting request did not go through, in the person's
 * words.
 *
 * `unavailable` carries the server's own sentence, and it must be shown as
 * it is: the gateway did not answer ("Try again."), or always allow changed
 * the permission and then could not release the call ("The permission was
 * changed, but the request is still waiting. Allow it once."). A fixed
 * "answered already" would tell an admin nothing happened when a tool is now
 * allowed for every agent session.
 */
export const approvalRefusalWords = (
  error: unknown,
  decision: V2ApprovalDecision,
): string => {
  if (!(error instanceof V2ApiError)) return COULD_NOT_ANSWER;
  if (error.code === "unavailable" && error.message) return error.message;
  if (decision === "always_allow") {
    if (error.status === 403)
      return "Only an admin or the owner can always allow. Approve it once instead.";
    if (error.status === 422)
      return "Always allow is not offered for this request any more. Approve it once instead.";
  }
  return COULD_NOT_ANSWER;
};
