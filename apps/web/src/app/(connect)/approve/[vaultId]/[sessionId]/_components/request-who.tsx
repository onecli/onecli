import { Bot } from "lucide-react";
import type { ApproveSession } from "@/lib/api/approve-link";
import { AppMark } from "@/lib/components/app-mark";
import {
  SAYS_IT_IS,
  sessionKind,
  startedByWords,
} from "@/lib/screens/sessions/session-words";
import { CardPart } from "./card-part";

export interface RequestWhoProps {
  session: Pick<ApproveSession, "name" | "kind" | "vault" | "startedBy">;
}

/**
 * Who asks, on one line: the session's name beside its mark, who started
 * it, and the vault. The name and the mark are what the agent says of
 * itself, so the name is said as its claim ("Says it is scout"). The
 * starter is what the server knows. The line wraps and is not cut. The
 * names are not for a browser to translate.
 */
export const RequestWho = ({ session }: RequestWhoProps) => {
  const known = sessionKind(session.kind);
  return (
    <CardPart className="flex min-w-0 items-start gap-2 border-t py-3 text-xs">
      <span
        aria-hidden="true"
        className="text-brand-ink flex size-4 shrink-0 items-center justify-center"
      >
        {known ? (
          <AppMark icon={known.icon} size={16} />
        ) : (
          <Bot className="size-4" />
        )}
      </span>
      <p className="text-muted-foreground min-w-0 wrap-anywhere">
        {SAYS_IT_IS}{" "}
        <span translate="no" className="text-foreground font-medium">
          {session.name}
        </span>
        {" · "}
        {startedByWords(session.startedBy)}
        {" · "}
        <span translate="no">{session.vault.name}</span>
      </p>
    </CardPart>
  );
};
