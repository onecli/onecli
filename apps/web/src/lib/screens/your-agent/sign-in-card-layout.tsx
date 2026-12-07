import { useId } from "react";
import { cn } from "@onecli/ui/lib/utils";
import { QuickstartStep } from "./quickstart-step";

/** The prompt box's words, wherever a prompt goes to the person's agent. */
export const PROMPT_BOX_LABEL = "Use this prompt";

export interface SignInCardLayoutProps extends React.ComponentProps<"section"> {
  /** The copyable prompt, or its placeholder. */
  prompt: React.ReactNode;
  /** Under "Copy the prompt": a copy button, or its placeholder. */
  copyAction: React.ReactNode;
  /** The bottom row: who it waits for, or its placeholder. */
  footer: React.ReactNode;
}

/**
 * Sign in, full width and the same on Overview and Agents: the title, its
 * line and the prompt on the left; the three numbered steps on the right;
 * a status row under a hairline. The card and its placeholder share it,
 * with the same words, so only the prompt, the copy button and the footer
 * fill in. Every step has a second row of one line's height (the copy
 * button, or a line of words), so the numbers sit evenly apart.
 */
export const SignInCardLayout = ({
  prompt,
  copyAction,
  footer,
  className,
  ...props
}: SignInCardLayoutProps) => {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className={cn("bg-card rounded-lg border px-6 pt-[22px] pb-4", className)}
      {...props}
    >
      <div className="grid gap-x-10 gap-y-5 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <h2
            id={headingId}
            className="text-base font-semibold tracking-[-0.01em]"
          >
            Sign in
          </h2>
          <p className="text-muted-foreground mt-1 mb-3.5 text-[13px] text-pretty">
            Your agent acts as you in OneCLI: it adds items, sets permissions
            and connects agents to vaults.
          </p>
          {prompt}
        </div>
        <ol className="flex min-w-0 flex-col gap-3.5 md:pl-6">
          <QuickstartStep step={1} title="Copy the prompt">
            {copyAction}
          </QuickstartStep>
          <QuickstartStep step={2} title="Paste it">
            <p className="text-muted-foreground text-[13px]">
              Claude Code, Codex, Cursor, or any agent with a terminal.
            </p>
          </QuickstartStep>
          <QuickstartStep step={3} title="Approve once in your browser">
            <p className="text-muted-foreground text-[13px]">
              From then on it acts as you.
            </p>
          </QuickstartStep>
        </ol>
      </div>
      <div className="border-border-soft mt-[18px] flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-2 border-t pt-3.5">
        {footer}
      </div>
    </section>
  );
};
