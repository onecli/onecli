"use client";

import { WaitingForAgent } from "@/lib/screens/agents/waiting-for-agent";
import { ConnectStep } from "@/lib/screens/onboarding/connect-step";
import { CopyPromptIcon } from "./copy-prompt-icon";
import { PROMPT_BOX_LABEL, SignInCardLayout } from "./sign-in-card-layout";

/** Sign in, while it waits for the person's agent: the prompt to copy, and
 *  a status line that turns into the agent's line once it signs in. */
export const SignInCard = () => (
  <SignInCardLayout
    prompt={<ConnectStep label={PROMPT_BOX_LABEL} />}
    copyAction={<CopyPromptIcon />}
    footer={
      <p role="status" className="flex items-center gap-2 text-[13px]">
        <WaitingForAgent>Waiting for you to sign in.</WaitingForAgent>
      </p>
    }
  />
);
