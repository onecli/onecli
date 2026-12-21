"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { PROMPT_LINES } from "./connect-step-skeleton";
import { CopyFailedNote } from "./copy-failed-note";
import { PromptBox } from "./prompt-box";

export interface PromptCopyProps {
  /** What is shown and copied. It holds no credential. */
  prompt: string;
}

/** A prompt for a coding agent in its box, with its Copy button. When the
 *  browser will not copy, it says to copy by hand. */
export const PromptCopy = ({ prompt }: PromptCopyProps) => {
  const { copied, copy } = useCopyToClipboard();
  const [copyFailed, setCopyFailed] = useState(false);
  return (
    <div className="flex min-w-0 flex-col gap-2 text-left">
      <PromptBox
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
