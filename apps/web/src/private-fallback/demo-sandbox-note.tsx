// `@private/demo-sandbox-note` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). This build makes no demo
// sandbox, so no session is one and the page shows nothing.
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";

export interface DemoSandboxNoteProps {
  session: Pick<AgentSessionSummary, "id" | "name" | "provider" | "vaultId">;
  /** The sandbox and its session are gone. */
  onEnded: () => void;
}

export const DemoSandboxNote = (props: DemoSandboxNoteProps): null => {
  void props;
  return null;
};
