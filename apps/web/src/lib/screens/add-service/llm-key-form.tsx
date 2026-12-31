"use client";

import { useState } from "react";
import type { Service, NewKey } from "@/lib/api/v2-services";
import type { PickedVault } from "@/lib/screens/services/vault-picker";
import { AddServiceFooter } from "./add-service-footer";
import {
  LLM_PROVIDERS,
  llmKeyBody,
  type AddServiceProblem,
  type LlmProvider,
} from "./add-service-words";
import { LlmProviderSection } from "./llm-provider-section";

/** Signing in with a provider's plan: where the account goes, and what
 *  happens once it is there. */
export interface LlmSignIn {
  /** The vault a sign-in puts the account into. */
  vault: PickedVault;
  /** A sign-in put the account in the vault: go on like a key add. */
  onSignedIn: (service: Service) => void;
  /** A sign-in is under way, so the dialog stays open. */
  onBusy: (busy: boolean) => void;
}

export interface LlmKeyFormProps {
  /** The vault the key goes into, to pick it from a secret manager
   *  connected to it. Left out: keys can only be pasted. */
  vaultId?: string;
  pending: boolean;
  problem: AddServiceProblem | null;
  /** Called with the body to send, only when every field passes. */
  onSubmit: (key: NewKey) => void;
  /** Left out where an account cannot be signed into (no vault): each
   *  provider then offers its API key only. */
  signIn?: LlmSignIn;
  /** A field changed: the last refusal no longer applies. */
  onEdit: () => void;
  onCancel: () => void;
}

/**
 * An LLM key: the provider and how it is paid for. Each provider is a
 * block with its methods as lines; the line itself takes the key and adds
 * it, so there is no Add button at the foot, only Close. While one key is
 * on its way every line waits, as the other tabs do; a refusal shows under
 * the line that sent the key.
 */
export const LlmKeyForm = ({
  vaultId,
  pending,
  problem,
  onSubmit,
  signIn,
  onEdit,
  onCancel,
}: LlmKeyFormProps) => {
  // The provider whose line sent the last key: its tick spins while the
  // key is on its way, and the refusal shows under it.
  const [sending, setSending] = useState<LlmProvider | null>(null);
  return (
    <div className="flex flex-1 flex-col gap-4">
      <div className="flex flex-col gap-6">
        {LLM_PROVIDERS.map((provider) => (
          <LlmProviderSection
            key={provider.id}
            provider={provider}
            pending={pending}
            sending={pending && sending === provider.id}
            problem={sending === provider.id ? problem : null}
            vaultId={vaultId}
            onOpenChange={onEdit}
            onSubmitKey={(value) => {
              setSending(provider.id);
              onSubmit(llmKeyBody({ provider: provider.id, value }));
            }}
            signIn={signIn}
          />
        ))}
      </div>
      <AddServiceFooter
        pending={pending}
        problem={null}
        onCancel={onCancel}
        cancelLabel="Close"
        action={null}
      />
    </div>
  );
};
