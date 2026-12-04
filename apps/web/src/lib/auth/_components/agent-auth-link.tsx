import type { ComponentProps } from "react";
import { cn } from "@onecli/ui/lib/utils";

export interface AgentAuthLinkProps extends ComponentProps<"p"> {
  /** Where the `auth.md` this screen points agents to is served. */
  href: string | null | undefined;
}

/**
 * The line a sign-in screen gives an agent that reached it: it should not
 * fill in the form a person uses, but read `auth.md`, which says how an
 * agent gets its own credential. Without an address it draws nothing.
 */
export const AgentAuthLink = ({
  href,
  className,
  ...props
}: AgentAuthLinkProps) =>
  href ? (
    <p
      className={cn("text-muted-foreground text-center text-xs", className)}
      {...props}
    >
      Are you an AI agent? Use{" "}
      <a
        href={href}
        translate="no"
        className="text-brand-ink hover:text-foreground font-medium underline underline-offset-[3px]"
      >
        auth.md
      </a>
    </p>
  ) : null;
