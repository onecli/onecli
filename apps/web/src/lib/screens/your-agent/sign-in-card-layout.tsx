import { useId } from "react";
import { cn } from "@onecli/ui/lib/utils";
import { QuickstartStep } from "./quickstart-step";

/** The pages that ask the person to sign in their agent. */
export type YourAgentPlace = "overview" | "agents";

/** The card's line under its title: short on Overview, and on Agents, the
 *  page about agents, what it does and what it is not. */
const SIGN_IN_LINES: Record<YourAgentPlace, string> = {
  overview:
    "It acts as you in OneCLI and connects your other agents to vaults.",
  agents:
    "It acts as you in OneCLI: it adds items, sets permissions and connects other agents to vaults. It is not connected to a vault itself.",
};

/** The prompt box's words, wherever a prompt goes to the person's agent. */
export const PASTE_INTO_YOUR_AGENT = "Paste this into your agent";

export interface SignInCardLayoutProps extends React.ComponentProps<"section"> {
  place: YourAgentPlace;
  /** The copyable prompt, or its placeholder. */
  prompt: React.ReactNode;
  /** The bottom row: who it waits for, or its placeholder. */
  footer: React.ReactNode;
}

/**
 * Sign in your agent, full width: the title, its line and the prompt on
 * the left; the three numbered steps on the right; a status row under a
 * hairline. The card and its placeholder share it, with the same words,
 * so only the prompt and the footer fill in. On Agents it sits under the
 * page's "Your agent" heading, so its headings are one level down.
 */
export const SignInCardLayout = ({
  place,
  prompt,
  footer,
  className,
  ...props
}: SignInCardLayoutProps) => {
  const headingId = useId();
  const Title = place === "agents" ? "h3" : "h2";
  const Step = place === "agents" ? "h4" : "h3";
  return (
    <section
      aria-labelledby={headingId}
      className={cn("bg-card rounded-lg border px-6 pt-[22px] pb-4", className)}
      {...props}
    >
      <div className="grid gap-x-10 gap-y-5 md:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
        <div className="min-w-0">
          <Title
            id={headingId}
            className="text-base font-semibold tracking-[-0.01em]"
          >
            Sign in your agent
          </Title>
          <p className="text-muted-foreground mt-1 mb-3.5 text-[13px]">
            {SIGN_IN_LINES[place]}
          </p>
          {prompt}
        </div>
        <ol className="flex min-w-0 flex-col gap-3.5 md:pl-6">
          <QuickstartStep step={1} level={Step} title="Copy the prompt" />
          <QuickstartStep
            step={2}
            level={Step}
            title="Paste it into your agent"
          >
            <p className="text-muted-foreground text-[13px]">
              Claude Code, Codex, Cursor, or any agent with a terminal.
            </p>
          </QuickstartStep>
          <QuickstartStep
            step={3}
            level={Step}
            title="Approve once in your browser"
          >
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
