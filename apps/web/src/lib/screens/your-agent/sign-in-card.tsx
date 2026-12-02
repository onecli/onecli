"use client";

import { WaitingForAgent } from "@/lib/screens/agents/waiting-for-agent";
import { ConnectStep } from "@/lib/screens/onboarding/connect-step";
import {
  PASTE_INTO_YOUR_AGENT,
  SignInCardLayout,
  type YourAgentPlace,
} from "./sign-in-card-layout";

/** Sign in your agent: the prompt to paste, the three steps, and the wait
 *  for the sign-in, which the page's own check ends. */
export const SignInCard = ({ place }: { place: YourAgentPlace }) => (
  <SignInCardLayout
    place={place}
    prompt={<ConnectStep label={PASTE_INTO_YOUR_AGENT} />}
    footer={
      <p role="status" className="flex items-center gap-2 text-[13px]">
        <WaitingForAgent>Waiting for your agent to sign in.</WaitingForAgent>
      </p>
    }
  />
);
