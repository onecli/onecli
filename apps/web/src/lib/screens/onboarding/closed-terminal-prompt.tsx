"use client";

import { Button } from "@onecli/ui/components/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@onecli/ui/components/collapsible";
import { PROMPT_BOX_LABEL } from "@/lib/screens/your-agent/sign-in-card-layout";
import { ConnectStep } from "./connect-step";

export interface ClosedTerminalPromptProps {
  /** The account the person's terminal signed in as: the dashboard's own. */
  signedInAs: string | null;
}

/**
 * For a person the first-run page sent back to their terminal: the prompt
 * again, behind a link, for when that terminal is gone. It names the
 * account the terminal signed in as, as the terminal's own prompt does.
 * The link stays where it is when the prompt opens, so keyboard focus
 * does too.
 */
export const ClosedTerminalPrompt = ({
  signedInAs,
}: ClosedTerminalPromptProps) => (
  <Collapsible className="flex flex-col gap-3">
    <p className="text-muted-foreground text-center text-xs">
      Closed your terminal?{" "}
      <CollapsibleTrigger asChild>
        <Button variant="link" className="h-auto p-0 text-xs">
          Get the prompt
        </Button>
      </CollapsibleTrigger>
    </p>
    <CollapsibleContent className="overflow-hidden motion-safe:data-[state=closed]:animate-collapsible-up motion-safe:data-[state=open]:animate-collapsible-down">
      <ConnectStep label={PROMPT_BOX_LABEL} signedInAs={signedInAs} />
    </CollapsibleContent>
  </Collapsible>
);
