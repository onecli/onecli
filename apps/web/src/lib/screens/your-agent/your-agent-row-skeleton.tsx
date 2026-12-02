import { Skeleton } from "@onecli/ui/components/skeleton";
import { ConnectAgentButtonSkeleton } from "./connect-agent-button-skeleton";
import type { YourAgentPlace } from "./sign-in-card-layout";
import { YourAgentRowLayout } from "./your-agent-row-layout";

/** The agent's line before the check answers: its words, with bars where
 *  the tile, the name and the aside go. */
export const YourAgentRowSkeleton = ({ place }: { place: YourAgentPlace }) => (
  <YourAgentRowLayout
    aria-hidden="true"
    place={place}
    tile={<Skeleton className="size-8 shrink-0" />}
    name={<Skeleton className="my-0.5 h-4 w-28" />}
    aside={
      place === "overview" ? (
        <ConnectAgentButtonSkeleton />
      ) : (
        <Skeleton className="h-4 w-32" />
      )
    }
  />
);
