import { AgentMark } from "@/app/(connect)/_components/agent-mark";
import { SAYS_IT_IS } from "@/app/(connect)/approve/[vaultId]/[sessionId]/_components/approve-words";
import type { McpAuthorization } from "@/lib/api/v2-mcp";
import { SENDS_YOU_BACK_TO } from "./authorize-words";

export interface AuthorizeWhoProps {
  request: Pick<McpAuthorization, "app" | "claimedName" | "returnHost">;
}

/** The agents among the chat apps, by the label their mark is filed
 *  under. Any other app gets the plain mark. */
const MARK_KIND = new Map<string, string>([
  ["claude-code", "claude"],
  ["codex", "codex"],
]);

/**
 * The top of the card: which app asks. An app OneCLI knows reads as our
 * name for it. Any other reads as the web address it proved, first, then
 * the name it gives itself, said as its own claim. Then where the browser
 * is sent after the answer. Every line wraps: none is cut. What the app
 * sent is not for a browser to translate.
 */
export const AuthorizeWho = ({ request }: AuthorizeWhoProps) => (
  <div className="flex min-w-0 items-center gap-3 border-b px-5 py-4">
    <AgentMark kind={MARK_KIND.get(request.app.id) ?? null} />
    <div className="flex min-w-0 flex-col gap-0.5">
      <p className="text-sm font-medium wrap-anywhere" translate="no">
        {request.app.name}
      </p>
      {request.claimedName !== null ? (
        <p className="text-muted-foreground text-xs wrap-anywhere">
          {SAYS_IT_IS} <span translate="no">{request.claimedName}</span>
        </p>
      ) : null}
      <p className="text-muted-foreground text-xs wrap-anywhere">
        {SENDS_YOU_BACK_TO} <span translate="no">{request.returnHost}</span>
      </p>
    </div>
  </div>
);
