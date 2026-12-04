"use client";

import { useRememberedSignIn } from "@/hooks/use-remembered-sign-in";
import { useApiScope } from "@/providers/api-scope-provider";
import { SignInCardSkeleton } from "./sign-in-card-skeleton";
import {
  YourAgentRowSkeleton,
  type YourAgentPlace,
} from "./your-agent-row-skeleton";

/**
 * The person's sign-in before the check answers, in the shape this browser
 * saw last for this person and organization: the signed-in line, or the
 * sign-in card. The route's loading picture and the page both draw it, so
 * a returning person's page does not draw the card and then shrink it.
 */
export const YourAgentSkeleton = ({ place }: { place: YourAgentPlace }) => {
  const [signedIn] = useRememberedSignIn(useApiScope().organizationId);
  return signedIn ? (
    <YourAgentRowSkeleton place={place} />
  ) : (
    <SignInCardSkeleton />
  );
};
