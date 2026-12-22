"use client";

import type { KeyValueInput } from "@/lib/api/v2-sources";
import { AppIcon } from "./app-icon";
import type { AddServiceProblem, LLM_PROVIDERS } from "./add-service-words";
import type { LlmSignIn } from "./llm-key-form";
import { LlmKeyRow } from "./llm-key-row";
import { LlmSignInRow } from "@private/llm-sign-in";

export interface LlmProviderSectionProps {
  provider: (typeof LLM_PROVIDERS)[number];
  /** A key is on its way, from this block or another: nothing can be sent. */
  pending: boolean;
  /** The key on its way is this block's: its tick spins. */
  sending: boolean;
  /** Why the API refused this block's last key, drawn under its line. */
  problem: AddServiceProblem | null;
  onOpenChange: (open: boolean) => void;
  onSubmitKey: (value: KeyValueInput) => void;
  /** The vault the key goes into, to pick it from a secret manager. */
  vaultId?: string;
  /** Left out, the provider offers its API key only. */
  signIn?: LlmSignIn;
}

/**
 * One provider, and the ways to pay for it: the subscription of the
 * person's own account, or an API key from the provider's console. A
 * vault may hold several keys for the same provider.
 */
export const LlmProviderSection = ({
  provider,
  pending,
  sending,
  problem,
  onOpenChange,
  onSubmitKey,
  vaultId,
  signIn,
}: LlmProviderSectionProps) => (
  <section
    aria-label={provider.name}
    className="bg-card divide-y rounded-lg border"
  >
    <div className="flex h-[60px] items-center gap-3 px-4">
      <AppIcon
        icon={provider.icon}
        darkIcon={provider.darkIcon}
        size={20}
        className="bg-muted size-9 rounded-lg border-0"
      />
      <span className="text-[15px] font-semibold">{provider.name}</span>
    </div>
    {signIn ? (
      <LlmSignInRow
        provider={provider.id}
        label={provider.planLabel}
        planUrl={provider.planUrl}
        vault={signIn.vault}
        onAdded={signIn.onSignedIn}
        onBusy={signIn.onBusy}
        disabled={pending}
      />
    ) : null}
    <LlmKeyRow
      vaultId={vaultId}
      host={provider.host}
      label={provider.keyLabel}
      keyUrl={provider.keyUrl}
      pending={pending}
      sending={sending}
      problem={problem}
      onOpenChange={onOpenChange}
      onSubmit={onSubmitKey}
    />
  </section>
);
