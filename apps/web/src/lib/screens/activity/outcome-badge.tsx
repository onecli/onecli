import { Badge } from "@onecli/ui/components/badge";
import {
  outcomeVariant,
  outcomeWords,
  type SteppedInOutcome,
} from "./activity-words";

/** What the gateway did with a request it did not simply pass: blocked
 *  by a rule, rate limited, or held for a person, with how that ended
 *  (approved, denied, ran out, cancelled). The words and the colour are
 *  `outcomeWords` and `outcomeVariant`. */
export const OutcomeBadge = ({ result, approval }: SteppedInOutcome) => (
  <Badge variant={outcomeVariant({ result, approval })}>
    {outcomeWords({ result, approval })}
  </Badge>
);
