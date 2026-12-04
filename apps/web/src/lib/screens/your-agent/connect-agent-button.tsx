"use client";

import { useState } from "react";
import Link from "next/link";
import { Plug } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { cn } from "@onecli/ui/lib/utils";
import { useYourAgent } from "@/hooks/use-keys";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { NewAgentPromptDialog } from "@/lib/screens/agents/new-agent-prompt-dialog";
import type { PickedVault } from "@/lib/screens/items/vault-picker";
import { ConnectAgentButtonSkeleton } from "./connect-agent-button-skeleton";

export interface ConnectAgentButtonProps {
  /** The vault the dialog starts on. Unset: the person's Personal vault. */
  vault?: PickedVault;
  /** Until the person's agent signs in, a link to where it does, beside
   *  the button. Unset: the button's tooltip says why it is off. */
  signInHref?: string;
}

/**
 * Connect an agent, the same on every page: it opens the prompt for the
 * person's signed-in agent. Before that agent signs in it is off, and says
 * why. A bar of its size holds its place while the check answers.
 */
export const ConnectAgentButton = ({
  vault,
  signInHref,
}: ConnectAgentButtonProps) => {
  const yourAgent = useYourAgent();
  const [open, setOpen] = useState(false);
  if (yourAgent.isPending) return <ConnectAgentButtonSkeleton />;

  const signedIn = yourAgent.key !== null;
  const button = (
    <Button disabled={!signedIn} onClick={() => setOpen(true)}>
      <Plug aria-hidden="true" />
      Connect an agent
    </Button>
  );
  if (signedIn)
    return (
      <>
        {button}
        <NewAgentPromptDialog
          open={open}
          onOpenChange={setOpen}
          vault={vault}
        />
      </>
    );
  if (signInHref)
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Link
          href={signInHref}
          className={cn(
            TEXT_LINK_CLASS,
            "text-muted-foreground hover:text-foreground text-[13px] underline-offset-4",
          )}
        >
          Sign in first
        </Link>
        {button}
      </div>
    );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* A disabled button gets no pointer events: the span takes the
            hover and the focus for the tooltip. */}
        <span
          tabIndex={0}
          className="focus-visible:ring-ring inline-flex rounded-sm outline-none focus-visible:ring-2"
        >
          {button}
        </span>
      </TooltipTrigger>
      <TooltipContent>Sign in first</TooltipContent>
    </Tooltip>
  );
};
