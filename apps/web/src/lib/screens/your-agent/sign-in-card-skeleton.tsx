import { Skeleton } from "@onecli/ui/components/skeleton";
import { ConnectStepSkeleton } from "@/lib/screens/onboarding/connect-step-skeleton";
import { CopyPromptIconSkeleton } from "./copy-prompt-icon-skeleton";
import { PROMPT_BOX_LABEL, SignInCardLayout } from "./sign-in-card-layout";

/** Sign in before the check answers: its words, with bars where the
 *  prompt, the copy button and the wait go. The wait's bar sits on one
 *  line of its 13px words (`1lh`), so the footer keeps its height. */
export const SignInCardSkeleton = () => (
  <SignInCardLayout
    aria-hidden="true"
    prompt={<ConnectStepSkeleton label={PROMPT_BOX_LABEL} />}
    copyAction={<CopyPromptIconSkeleton />}
    footer={
      <div className="flex h-[1lh] items-center text-[13px]">
        <Skeleton className="h-3.5 w-48" />
      </div>
    }
  />
);
