import { db, type Prisma } from "@onecli/db";
import {
  parseAnthropicMetadata,
  parseOpenaiMetadata,
} from "../validations/secret";
import {
  LLM_PROVIDER_IDS,
  isLlmProviderId,
  llmProvider,
} from "../llm/registry";
import type { LlmAuthMode, LlmProviderId } from "../llm/types";
import { injectableSecretWhere } from "./injectable-secrets";

/**
 * Which LLM key an agent actually has, answered with the GATEWAY'S OWN
 * predicate (§3.2/§3.10).
 *
 * Everything here is built on `injectableSecretWhere`, which is the same
 * question the gateway asks and which fails closed (no grants selects
 * nothing, never the pool). That is the point: a second opinion about
 * what will inject is worse than no opinion, because it produces an agent the
 * dashboard calls ready and the gateway 401s.
 *
 * The credential VALUE never appears here.
 */

export interface ResolvedLlmCredential {
  provider: LlmProviderId;
  secretId: string;
  authMode: LlmAuthMode;
  /** "workspace" | "organization": which grant won, for explaining the choice. */
  scope: string;
  /** 1Password-sourced secrets have no stored value the control plane can read. */
  hasReadableValue: boolean;
}

const authModeOf = (
  provider: LlmProviderId,
  metadata: unknown,
): LlmAuthMode => {
  const parsed =
    provider === "anthropic"
      ? parseAnthropicMetadata(metadata)
      : parseOpenaiMetadata(metadata);
  // Legacy secrets predate the metadata; api-key is what the container builder
  // assumes for them too, so the two agree by construction.
  return parsed?.authMode ?? "api-key";
};

/**
 * Narrow a secret row to one this registry can serve, at the OBJECT level — so
 * the `type` field is narrowed on the row itself and no `as` cast is needed
 * downstream.
 */
const isLlmSecret = <T extends { type: string }>(
  secret: T,
): secret is T & { type: LlmProviderId } => isLlmProviderId(secret.type);

/**
 * Rank two reachable keys. SCOPE FIRST — a workspace-level grant beats an
 * org-level one, because it is the more specific and more deliberate act, and
 * because it is already how the gateway resolves two keys of the SAME type
 * (`SCOPE_PRECEDENCE` in `injectable-secrets`). Provider order only separates
 * keys that tie on scope, so the answer never depends on which provider
 * someone happened to configure first.
 *
 * The comparator must be TOTAL. Two keys of the same type at the same scope
 * are a real state, and leaving them to the order Postgres happened to return
 * is the exact defect `SCOPE_PRECEDENCE` exists to prevent — worse here,
 * because `secretId` decides which key the catalog is fetched with, so a
 * wobble could list models with a different key than the gateway injects.
 */
const rank = (secret: { scope: string; type: LlmProviderId; id: string }) =>
  [
    secret.scope === "workspace" ? 0 : 1,
    llmProvider(secret.type).order,
  ] as const;

const byPrecedence = (
  a: { scope: string; type: LlmProviderId; id: string },
  b: { scope: string; type: LlmProviderId; id: string },
): number => {
  const [aScope, aProvider] = rank(a);
  const [bScope, bProvider] = rank(b);
  // Falls through to the id so the answer is stable for genuine ties.
  return aScope - bScope || aProvider - bProvider || a.id.localeCompare(b.id);
};

export const resolveAgentLlmCredential = async (
  agent: { id: string; workspaceId: string },
  organizationId: string,
  /** Pass a `where` you already computed — it costs three queries to build. */
  precomputedWhere?: Prisma.SecretWhereInput,
): Promise<ResolvedLlmCredential | null> => {
  const where =
    precomputedWhere ??
    (await injectableSecretWhere(agent, agent.workspaceId, organizationId));
  const candidates = await db.secret.findMany({
    where: {
      deletedAt: null,
      AND: [where, { type: { in: LLM_PROVIDER_IDS } }],
    },
    select: {
      id: true,
      type: true,
      scope: true,
      metadata: true,
      valueSource: true,
      encryptedValue: true,
    },
  });

  const winner = candidates.filter(isLlmSecret).sort(byPrecedence)[0];
  if (!winner) return null;

  return {
    provider: winner.type,
    secretId: winner.id,
    authMode: authModeOf(winner.type, winner.metadata),
    scope: winner.scope,
    hasReadableValue:
      winner.valueSource !== "onepassword" && winner.encryptedValue !== null,
  };
};
