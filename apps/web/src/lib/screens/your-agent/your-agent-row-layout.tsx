import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { YourAgentTile } from "./your-agent-tile";

export interface YourAgentRowLayoutProps extends Omit<
  React.ComponentProps<"section">,
  "title"
> {
  /** "<first name> is connected". Null while it loads: a bar of its
   *  line's height in its place. */
  name: string | null;
  /** On the right: Connect an agent (Overview) or the day it signed in
   *  (Agents), or a placeholder. On a phone it takes its own full-width
   *  row under the words. */
  aside: React.ReactNode;
}

/**
 * The person's sign-in on one line, its own "Your agent" region on
 * Overview and Agents alike: the terminal tile, who is connected, what
 * their agent can do, and the aside. The row and its placeholder share it,
 * with the same tile and words, so the line keeps its height when it fills
 * in. This is the one place that draws the name's placeholder.
 */
export const YourAgentRowLayout = ({
  name,
  aside,
  className,
  ...props
}: YourAgentRowLayoutProps) => (
  <section
    aria-label="Your agent"
    className={cn(
      "bg-card flex flex-wrap items-center gap-3 rounded-lg border px-4 py-3 sm:pr-3",
      className,
    )}
    {...props}
  >
    <YourAgentTile />
    <div className="min-w-0 flex-1">
      <div className="min-w-0 truncate text-sm font-medium">
        {name ?? <Skeleton className="my-0.5 h-4 w-28" />}
      </div>
      <p className="text-muted-foreground text-[13px] text-pretty">
        Your agent adds items, sets permissions and connects agents to vaults.
      </p>
    </div>
    <div className="flex shrink-0 items-center max-sm:basis-full max-sm:*:w-full">
      {aside}
    </div>
  </section>
);
