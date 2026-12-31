// `@private/llm-sign-in` resolves here when this build has no `src/private`
// folder (tsconfig `paths`). This build has no account sign-in for LLM
// providers, so a provider offers its API key only and the line is not drawn.
import type { Service } from "@/lib/api/v2-services";
import type { LlmProvider } from "@/lib/screens/add-service/add-service-words";
import type { PickedVault } from "@/lib/screens/services/vault-picker";

export interface LlmSignInRowProps {
  provider: LlmProvider;
  label: string;
  planUrl: string;
  vault: PickedVault;
  onAdded: (service: Service) => void;
  onBusy: (busy: boolean) => void;
  disabled?: boolean;
}

export const LlmSignInRow = (props: LlmSignInRowProps) => {
  void props;
  return null;
};
