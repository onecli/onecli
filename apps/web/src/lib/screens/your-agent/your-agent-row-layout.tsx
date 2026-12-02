import { Badge } from "@onecli/ui/components/badge";
import { cn } from "@onecli/ui/lib/utils";
import type { YourAgentPlace } from "./sign-in-card-layout";

export interface YourAgentRowLayoutProps extends Omit<
  React.ComponentProps<"div">,
  "title"
> {
  place: YourAgentPlace;
  /** The agent's tile, or its placeholder. */
  tile: React.ReactNode;
  /** "Tomer's Claude", or its placeholder. */
  name: React.ReactNode;
  /** On the right: Connect an agent (Overview) or the day it signed in
   *  (Agents), or a placeholder. On a phone it takes its own full-width
   *  row under the words. */
  aside: React.ReactNode;
}

/**
 * The person's signed-in agent on one line: its tile, its name with the
 * Acts as you tag, what it can do, and the aside. The row and its
 * placeholder share it, so the line keeps its height when it fills in. On
 * Overview it is its own region; on Agents the page's "Your agent"
 * section already names it.
 */
export const YourAgentRowLayout = ({
  place,
  tile,
  name,
  aside,
  className,
  ...props
}: YourAgentRowLayoutProps) => {
  const Row = place === "overview" ? "section" : "div";
  return (
    <Row
      aria-label={place === "overview" ? "Your agent" : undefined}
      className={cn(
        "bg-card flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3 sm:pr-3",
        className,
      )}
      {...props}
    >
      {tile}
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-center gap-2 text-sm font-medium">
          <div className="min-w-0 truncate">{name}</div>
          <Badge variant="secondary">Acts as you</Badge>
        </div>
        <p className="text-muted-foreground text-[13px]">
          It adds items, sets permissions and connects agents to vaults.
        </p>
      </div>
      <div className="flex shrink-0 items-center max-sm:basis-full max-sm:*:w-full">
        {aside}
      </div>
    </Row>
  );
};
