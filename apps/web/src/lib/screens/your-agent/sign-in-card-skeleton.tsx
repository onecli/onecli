import { Skeleton } from "@onecli/ui/components/skeleton";
import { ConnectStepSkeleton } from "@/lib/screens/onboarding/connect-step-skeleton";
import {
  PASTE_INTO_YOUR_AGENT,
  SignInCardLayout,
  type YourAgentPlace,
} from "./sign-in-card-layout";

/** Sign in your agent before the check answers: its words, with bars
 *  where the prompt and the wait go. */
export const SignInCardSkeleton = ({ place }: { place: YourAgentPlace }) => (
  <SignInCardLayout
    aria-hidden="true"
    place={place}
    prompt={<ConnectStepSkeleton label={PASTE_INTO_YOUR_AGENT} />}
    footer={<Skeleton className="h-4 w-56" />}
  />
);
