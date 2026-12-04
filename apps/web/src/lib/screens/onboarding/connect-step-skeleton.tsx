import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { pinnedOrigins } from "@private/browser-auth";
import { buildConnectPrompt, HOSTED_API_ORIGIN } from "./connect-prompt";
import { PromptBox } from "./prompt-box";

/** How the prompt's lines wrap. The placeholder wraps the same way, so
 *  it stays as tall as the prompt. */
export const PROMPT_LINES = "break-words whitespace-pre-wrap";

/** A default install's API, where a self-host's own address will go. */
const DEFAULT_SELF_HOST_API_ORIGIN = "http://localhost:10256";

/**
 * The prompt the placeholder is drawn from. Only the browser knows the
 * address (see `ConnectStep`), so it stands in: the hosted API on a build
 * that pins its origins, where the prompt names no address, and a default
 * install's on every other. It is baked into the build, so the server and
 * the browser draw the same placeholder.
 */
const PROMPT_SHAPE = buildConnectPrompt(
  pinnedOrigins ? HOSTED_API_ORIGIN : DEFAULT_SELF_HOST_API_ORIGIN,
);

/** The connect prompt before it can be shown: its box, a bar where the
 *  copy button will be, and the prompt's own words drawn as bars. They
 *  wrap where the prompt will at any width, so the box keeps its height
 *  when the prompt fills in, on a phone as on the Overview's narrow card.
 *  The box is `bg-muted`, the colour a skeleton draws in by default, so
 *  the words take the next shade up. */
export const ConnectStepSkeleton = ({ label }: { label?: string } = {}) => (
  <div aria-hidden="true">
    <PromptBox label={label} action={<Skeleton className="h-7 w-[72px]" />}>
      <div className={cn(PROMPT_LINES, "select-none")} translate="no">
        <Skeleton className="bg-muted-strong inline box-decoration-clone text-transparent">
          {PROMPT_SHAPE}
        </Skeleton>
      </div>
    </PromptBox>
  </div>
);
