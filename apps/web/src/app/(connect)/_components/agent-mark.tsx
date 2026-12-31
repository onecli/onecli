import { Bot } from "lucide-react";
import { AppIcon } from "@/lib/screens/add-service/app-icon";
import { sessionKind } from "@/lib/screens/sessions/session-words";

export interface AgentMarkProps {
  /** The label the agent sent (`claude-code`). Null: it sent none. */
  kind: string | null;
}

/**
 * The mark beside what an agent says it is: the logo of an agent this
 * build knows, from its own fixed list, else the robot. Nothing the agent
 * sends picks a picture: an unknown label gets the robot too.
 */
export const AgentMark = ({ kind }: AgentMarkProps) => {
  const known = sessionKind(kind);
  return known ? (
    <AppIcon icon={known.icon} size={20} className="size-9" />
  ) : (
    <span
      aria-hidden="true"
      className="bg-brand-wash text-brand-ink flex size-9 shrink-0 items-center justify-center"
    >
      <Bot className="size-5" />
    </span>
  );
};
