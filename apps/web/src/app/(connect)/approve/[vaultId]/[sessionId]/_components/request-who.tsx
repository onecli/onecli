import { AgentMark } from "@/app/(connect)/_components/agent-mark";
import type { ApproveSession } from "@/lib/api/approve-link";
import { inVault, SAYS_IT_IS, startedByWords } from "./approve-words";

export interface RequestWhoProps {
  session: Pick<ApproveSession, "name" | "kind" | "vault" | "startedBy">;
}

/**
 * The top of the card: who asks. The session's name, said as the agent's
 * own claim ("Says it is scout") beside its mark, then who started the
 * session and the vault. The name and the mark are what the agent says of
 * itself, and the starter is what the server knows. Every line wraps: none
 * is cut. The session's name is not for a browser to translate.
 */
export const RequestWho = ({ session }: RequestWhoProps) => (
  <div className="flex min-w-0 items-center gap-3 border-b px-5 py-4">
    <AgentMark kind={session.kind} />
    <div className="flex min-w-0 flex-col gap-0.5">
      <p className="text-sm font-medium wrap-anywhere">
        {SAYS_IT_IS} <span translate="no">{session.name}</span>
      </p>
      <p className="text-muted-foreground text-xs wrap-anywhere">
        {startedByWords(session.startedBy)}
      </p>
      <p className="text-muted-foreground text-xs wrap-anywhere">
        {inVault(session.vault.name)}
      </p>
    </div>
  </div>
);
