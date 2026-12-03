"use client";

import { useState, useSyncExternalStore } from "react";
import { Check, Copy } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { API_ORIGIN } from "@/lib/api-fetch";
import { buildConnectPrompt } from "./connect-prompt";
import { ConnectStepSkeleton } from "./connect-step-skeleton";
import { PromptBox } from "./prompt-box";

const noopSubscribe = () => () => {};

/** The same one-line prompt is shown and copied. It holds no credential. */
export const ConnectStep = ({ label }: { label?: string } = {}) => {
  // Only the browser knows the address it reaches the API on (a dev stack
  // and a tunnel answer on the address the page was opened at). Until
  // hydration the prompt is a placeholder, so the server HTML matches the
  // first client render and holds no button to press before it works.
  const origin = useSyncExternalStore(
    noopSubscribe,
    () => API_ORIGIN,
    () => null,
  );
  const prompt = origin === null ? null : buildConnectPrompt(origin);
  const { copied, copy } = useCopyToClipboard();
  const [copyFailed, setCopyFailed] = useState(false);
  if (origin !== null && !prompt)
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
        <p
          aria-label="Prompt"
          className="break-words whitespace-pre-wrap"
          translate="no"
        >
          {prompt}
        </p>
      </PromptBox>
      {copyFailed ? (
        <p role="alert" className="text-destructive text-sm">
          Could not copy. Select the prompt and copy it by hand.
        </p>
      ) : null}
    </div>
  );
};
