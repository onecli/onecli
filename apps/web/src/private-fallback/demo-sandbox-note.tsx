// `@private/demo-sandbox-note` resolves here when this build has no
// `src/private` folder (tsconfig `paths`). This build makes no demo
// sandbox, so no agent is one and the page shows nothing.
import type { ConnectedAgent } from "@/lib/api/v2-agents";

export interface DemoSandboxNoteProps {
  agent: Pick<ConnectedAgent, "id" | "name" | "provider" | "vaultId">;
  /** The sandbox and its agent are gone. */
  onEnded: () => void;
}

export const DemoSandboxNote = (props: DemoSandboxNoteProps): null => {
  void props;
  return null;
};
