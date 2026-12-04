"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { ConnectStepSkeleton, PROMPT_LINES } from "./connect-step-skeleton";
import { CopyFailedNote } from "./copy-failed-note";
import { PromptBox } from "./prompt-box";
import { useConnectPrompt } from "./use-connect-prompt";

export interface ConnectStepProps {
  /** The box's words. Unset: "Prompt". */
  label?: string;
  /** The account this person's terminal signed in as, when it has. */
  signedInAs?: string | null;
}

/** The same prompt is shown and copied. It holds no credential. Until
 *  hydration it is a placeholder (`useConnectPrompt`). */
export const ConnectStep = ({
  label,
  signedInAs = null,
}: ConnectStepProps = {}) => {
  const { hydrated, prompt } = useConnectPrompt(signedInAs);
  const { copied, copy } = useCopyToClipboard();
  const [copyFailed, setCopyFailed] = useState(false);
  if (hydrated && !prompt)
    return (
      <p role="alert">Could not show the prompt. Check the API address.</p>
    );
  if (!prompt) return <ConnectStepSkeleton label={label} />;
  return (
    <div className="flex flex-col gap-2 text-left">
      <PromptBox
        label={label}
        action={
          <Button
            size="sm"
            aria-label={copied ? "Copied" : "Copy prompt"}
            onClick={() => {
              void copy(prompt).then((ok) => setCopyFailed(!ok));
            }}
          >
            {copied ? (
              <Check aria-hidden="true" />
            ) : (
              <Copy aria-hidden="true" />
            )}
            {copied ? "Copied" : "Copy"}
          </Button>
        }
      >
        <p aria-label="Prompt" className={PROMPT_LINES} translate="no">
          {prompt}
        </p>
      </PromptBox>
      {copyFailed ? <CopyFailedNote /> : null}
    </div>
  );
};
