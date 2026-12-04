import { Skeleton } from "@onecli/ui/components/skeleton";
import { ConnectAgentButtonSkeleton } from "./connect-agent-button-skeleton";
import { YourAgentRowLayout } from "./your-agent-row-layout";

/** The pages that show the person's sign-in. Only the row's right side
 *  differs between them. */
export type YourAgentPlace = "overview" | "agents";

/** The signed-in line before the check answers: its tile and words, with
 *  bars where the name and the aside go. */
export const YourAgentRowSkeleton = ({ place }: { place: YourAgentPlace }) => (
  <YourAgentRowLayout
    aria-hidden="true"
    name={null}
    aside={
      place === "overview" ? (
        <ConnectAgentButtonSkeleton />
      ) : (
        <Skeleton className="h-4 w-32" />
      )
    }
  />
);
