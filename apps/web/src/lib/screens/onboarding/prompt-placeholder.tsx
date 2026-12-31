import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { PromptBox } from "./prompt-box";

/** How a prompt's lines wrap. Its placeholder wraps the same way, so it
 *  stays as tall as the prompt. */
export const PROMPT_LINES = "break-words whitespace-pre-wrap";

export interface PromptPlaceholderProps {
  /** The prompt as it will read, or close to it. Its words are drawn as
   *  bars, so they wrap where the prompt will. */
  shape: string;
}

/** A prompt before it can be shown: its box, a bar where the copy button
 *  will be, and the prompt's own words drawn as bars. They wrap where the
 *  prompt will at any width, so the box keeps its height when the prompt
 *  fills in. The box is `bg-muted`, the colour a skeleton draws in by
 *  default, so the words take the next shade up. Hidden from screen
 *  readers: the caller says what is loading. */
export const PromptPlaceholder = ({ shape }: PromptPlaceholderProps) => (
  <div aria-hidden="true">
    <PromptBox action={<Skeleton className="h-7 w-[72px]" />}>
      <div className={cn(PROMPT_LINES, "select-none")} translate="no">
        <Skeleton className="bg-muted-strong inline box-decoration-clone text-transparent">
          {shape}
        </Skeleton>
      </div>
    </PromptBox>
  </div>
);
