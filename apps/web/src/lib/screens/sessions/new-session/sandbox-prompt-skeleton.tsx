import { PromptPlaceholder } from "@/lib/screens/onboarding/prompt-placeholder";

export interface SandboxPromptSkeletonProps {
  /** The prompt as it would read with every service. Its words are drawn
   *  as bars, so they wrap where the prompt will. */
  shape: string;
}

/** The sandbox prompt before its services are read: the prompt's own
 *  placeholder, so the dialog keeps its height when the prompt fills in,
 *  as one status for a screen reader. */
export const SandboxPromptSkeleton = ({
  shape,
}: SandboxPromptSkeletonProps) => (
  <div
    role="status"
    aria-label="Loading the prompt"
    className="flex min-w-0 flex-col gap-2 text-left"
  >
    <PromptPlaceholder shape={shape} />
  </div>
);
