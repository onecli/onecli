import { cn } from "@onecli/ui/lib/utils";
import { COMMAND_LABEL } from "./command-words";

export interface ApprovalCommandProps {
  /** The command line, as the agent gave it. */
  command: string;
  className?: string;
}

/**
 * The command a waiting request came from, under its name. It is text the
 * agent wrote, so it is drawn as text and nothing else: never markup,
 * never a link. It wraps anywhere, so a long line cannot widen what holds
 * it, and a browser that translates the page leaves it alone.
 */
export const ApprovalCommand = ({
  command,
  className,
}: ApprovalCommandProps) => (
  <dl className={cn("flex min-w-0 flex-col gap-1", className)}>
    <dt className="text-muted-foreground text-xs">{COMMAND_LABEL}</dt>
    <dd
      translate="no"
      className="bg-muted/60 min-w-0 px-3 py-2 font-mono text-xs whitespace-pre-wrap wrap-anywhere"
    >
      {command}
    </dd>
  </dl>
);
