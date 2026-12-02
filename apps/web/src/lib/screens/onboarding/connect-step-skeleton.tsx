import { Skeleton } from "@onecli/ui/components/skeleton";
import { PromptBox } from "./prompt-box";

/** The connect prompt before it can be shown: its box, with bars where
 *  the copy button and the prompt's lines will be. */
export const ConnectStepSkeleton = ({ label }: { label?: string } = {}) => (
  <div aria-hidden="true">
    <PromptBox label={label} action={<Skeleton className="h-7 w-[72px]" />}>
      <div className="flex flex-col gap-2 py-0.5">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </div>
    </PromptBox>
  </div>
);
