import { ExternalLink } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import { CopyField } from "@/lib/components/copy-field";
import { TEXT_LINK_CLASS } from "@/lib/components/text-link-class";
import { OverviewCard } from "./overview-card";
import { CHAT_APPS_GUIDE_URL } from "./vault-overview-words";

export interface McpAddressCardProps {
  /** The vault's own MCP address, as the API answers it. */
  mcpUrl: string;
}

/**
 * The Overview's last block: the address a chat app is given to use this
 * vault, to copy, with the guide that says where it goes in each app. An
 * app that connects to it is approved for this vault and no other.
 */
export const McpAddressCard = ({ mcpUrl }: McpAddressCardProps) => (
  <OverviewCard
    title="Use this vault from a chat app"
    aside={
      <a
        href={CHAT_APPS_GUIDE_URL}
        target="_blank"
        rel="noopener noreferrer"
        className={cn(
          TEXT_LINK_CLASS,
          "touch-reach inline-flex items-center gap-1",
        )}
      >
        Read the guide
        <ExternalLink aria-hidden="true" className="size-3 shrink-0" />
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    }
  >
    <p className="text-muted-foreground text-sm">
      Add this MCP address to ChatGPT, Claude or another chat app. It connects
      to this vault and no other, and you approve it before it can use anything.
    </p>
    <CopyField
      value={mcpUrl}
      label="MCP address"
      copyLabel="Copy the MCP address"
    />
  </OverviewCard>
);
