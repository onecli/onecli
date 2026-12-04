"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { CopyFailedNote } from "@/lib/screens/onboarding/copy-failed-note";
import { useConnectPrompt } from "@/lib/screens/onboarding/use-connect-prompt";
import { CopyPromptIconSkeleton } from "./copy-prompt-icon-skeleton";

/** The copy mark under "Copy the prompt": copies the same prompt the box
 *  shows. A placeholder until hydration, as the box. Nothing for an
 *  address the prompt cannot carry: the box says why. A 24px target that
 *  takes a line's height (`-my-0.5`, and `flex` so no text line wraps
 *  it), its icon in line with the title. */
export const CopyPromptIcon = () => {
  const { hydrated, prompt } = useConnectPrompt();
  const { copied, copy } = useCopyToClipboard();
  const [copyFailed, setCopyFailed] = useState(false);
  if (!hydrated) return <CopyPromptIconSkeleton />;
  if (!prompt) return null;
  return (
    <>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label={copied ? "Copied" : "Copy the prompt"}
        onClick={() => {
          void copy(prompt).then((ok) => setCopyFailed(!ok));
        }}
        className="text-muted-foreground -my-0.5 -ml-[5px] flex"
      >
        {copied ? (
          <Check aria-hidden="true" className="size-3.5" />
        ) : (
          <Copy aria-hidden="true" className="size-3.5" />
        )}
      </Button>
      {copyFailed ? <CopyFailedNote className="mt-1 text-[13px]" /> : null}
    </>
  );
};
