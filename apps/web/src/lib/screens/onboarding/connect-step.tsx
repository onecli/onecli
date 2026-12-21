"use client";

import { ConnectStepSkeleton } from "./connect-step-skeleton";
import { PromptCopy } from "./prompt-copy";
import { useConnectPrompt } from "./use-connect-prompt";

/** The same prompt is shown and copied. It holds no credential. Until
 *  hydration it is a placeholder (`useConnectPrompt`). */
export const ConnectStep = () => {
  const { hydrated, prompt } = useConnectPrompt();
  if (hydrated && !prompt)
    return (
      <p role="alert">Could not show the prompt. Check the API address.</p>
    );
  if (!prompt) return <ConnectStepSkeleton />;
  return <PromptCopy prompt={prompt} />;
};
