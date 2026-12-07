import { Badge } from "@onecli/ui/components/badge";
import { RESULT_WORDS, type SteppedInResult } from "./activity-words";

/** Each outcome's badge colour. */
const OUTCOME_VARIANT = {
  blocked: "never",
  approval: "ask",
  rate_limited: "ask",
} as const satisfies Record<SteppedInResult, "never" | "ask">;

/** What the gateway did with a request it did not simply pass: blocked
 *  by a rule, held for approval, or rate limited. */
export const OutcomeBadge = ({ result }: { result: SteppedInResult }) => (
  <Badge variant={OUTCOME_VARIANT[result]}>{RESULT_WORDS[result]}</Badge>
);
