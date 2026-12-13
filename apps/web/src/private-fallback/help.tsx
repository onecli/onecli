"use client";

// `@private/help` resolves here when this build has no `src/private` folder
// (tsconfig `paths`). A self-hosted dashboard has no team to mail: Help is
// the community, in a new tab.
import { CircleHelp } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import { HELP_LINK_CLASS } from "@/lib/help/help-link-class";
import { ScreensHelpLink } from "@/lib/dashboard/screens-shell/screens-help-link";

/** The community's server, where a self-hoster asks for help. */
const DISCORD_URL = "https://discord.gg/PSztzsQB3g";

export const HelpEntry = ({ folded }: { folded: boolean }) => (
  <ScreensHelpLink
    title="Help"
    href={DISCORD_URL}
    icon={CircleHelp}
    folded={folded}
  />
);

/** "Need help?" at the foot of a dialog: the community, in a new tab. */
export const HelpLink = ({ className }: { className?: string }) => (
  <a
    href={DISCORD_URL}
    target="_blank"
    rel="noopener noreferrer"
    className={cn(HELP_LINK_CLASS, className)}
  >
    Need help?
  </a>
);
