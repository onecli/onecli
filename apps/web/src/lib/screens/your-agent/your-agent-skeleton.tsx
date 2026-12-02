"use client";

import { useRememberedSignIn } from "@/hooks/use-remembered-sign-in";
import { useApiScope } from "@/providers/api-scope-provider";
import { SignInCardSkeleton } from "./sign-in-card-skeleton";
import type { YourAgentPlace } from "./sign-in-card-layout";
import { YourAgentRowSkeleton } from "./your-agent-row-skeleton";

/**
 * The person's agent before the sign-in check answers, in the shape this
 * browser saw last for the page's organization: the agent's line, or the
 * sign-in card. The route's loading picture and the page both draw it, so
 * a returning person's page does not draw the card and then shrink it.
 */
export const YourAgentSkeleton = ({ place }: { place: YourAgentPlace }) => {
  const [signedIn] = useRememberedSignIn(useApiScope().organizationId);
  return signedIn ? (
    <YourAgentRowSkeleton place={place} />
  ) : (
    <SignInCardSkeleton place={place} />
  );
};
