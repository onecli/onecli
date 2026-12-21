import { Skeleton } from "@onecli/ui/components/skeleton";
import { cn } from "@onecli/ui/lib/utils";
import { PROMPT_LINES } from "@/lib/screens/onboarding/connect-step-skeleton";
import { PromptBox } from "@/lib/screens/onboarding/prompt-box";

export interface SandboxPromptSkeletonProps {
  /** The prompt as it would read with every service. Its words are drawn
   *  as bars, so they wrap where the prompt will. */
  shape: string;
}

/** The sandbox prompt before its services are read: the same box, a bar
 *  where the copy button will be, and the prompt's words drawn as bars.
 *  The dialog then keeps its height when the prompt fills in. The box is
 *  `bg-muted`, the colour a skeleton draws in by default, so the words
 *  take the next shade up. */
export const SandboxPromptSkeleton = ({
  shape,
}: SandboxPromptSkeletonProps) => (
  <div
    role="status"
    aria-label="Loading the prompt"
    className="flex min-w-0 flex-col gap-2 text-left"
  >
    <div aria-hidden="true">
      <PromptBox action={<Skeleton className="h-7 w-[72px]" />}>
        <div className={cn(PROMPT_LINES, "select-none")} translate="no">
          <Skeleton className="bg-muted-strong inline box-decoration-clone text-transparent">
            {shape}
          </Skeleton>
        </div>
      </PromptBox>
    </div>
  </div>
);
