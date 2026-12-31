import { V2ApiError } from "@/lib/api/v2-client";
import { isPlanRefusal } from "@/lib/screens/refusals";

export type RuleWrite = "create" | "save" | "switch" | "delete";

export interface RuleWriteProblem {
  message: string;
  /** To quote when asking for help. Only on a failure we cannot explain. */
  requestId: string | null;
}

const FAILED: Record<RuleWrite, string> = {
  create: "Could not create the rule. Nothing changed. Try again.",
  save: "Could not save the rule. Nothing changed. Try again.",
  switch: "Could not switch the rule. Nothing changed. Try again.",
  delete: "Could not delete the rule. Nothing changed. Try again.",
};

/**
 * What to tell the person when a rule write is refused. A 422 carries the
 * API's own reason (a host the gateway cannot match, a rule the checks
 * refuse): it names what to fix, so it is shown as it is.
 */
export const ruleWriteProblem = (
  error: unknown,
  write: RuleWrite,
): RuleWriteProblem => {
  if (!(error instanceof V2ApiError))
    return { message: FAILED[write], requestId: null };
  switch (error.status) {
    case 403:
    case 404:
      return {
        message: isPlanRefusal(error)
          ? "Not saved. This organization's plan does not include what this rule uses."
          : "This rule is gone, or you can no longer change the organization's rules.",
        requestId: null,
      };
    case 409:
      return { message: error.message, requestId: null };
    case 422:
      return { message: error.message, requestId: null };
    default:
      return { message: FAILED[write], requestId: error.requestId };
  }
};
