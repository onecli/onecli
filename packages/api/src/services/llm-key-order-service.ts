import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getServiceLinkHooks } from "../providers/hooks/service-link-hooks";
import { credentialPoolWhere } from "./policy-simulate/principal-set";
import { ServiceError } from "./errors";
import { assertVaultAccess } from "./vault-service";
import type { VaultCaller } from "./vault-service";

/**
 * The order a vault's LLM keys are tried in, per provider. A request that
 * names no key gets the first one that is not resting, and the gateway
 * moves on down the list when a key is refused.
 *
 * The effective order is written twice: here, and in the gateway's
 * `llm_rank` (Rust). Change one, change the other. Sorted by:
 * a saved place first (lowest first), then subscriptions before API keys,
 * then the vault's own key before a shared one, then id.
 */

/** The providers that take part. Anthropic only for now. */
export const LLM_ORDER_PROVIDERS = ["anthropic"] as const;
export type LlmOrderProvider = (typeof LLM_ORDER_PROVIDERS)[number];

export type LlmKeyPlan = "subscription" | "api_key";

export interface LlmKeyOrderServiceView {
  id: string;
  name: string;
  plan: LlmKeyPlan;
  shared: boolean;
  enabled: boolean;
}

export interface LlmKeyOrderView {
  provider: LlmOrderProvider;
  custom: boolean;
  services: LlmKeyOrderServiceView[];
}

interface RankedKey extends LlmKeyOrderServiceView {
  position: number | null;
}

/** A subscription is a key signed in with OAuth. Anything else is an API key. */
export const planOf = (metadata: Prisma.JsonValue | null): LlmKeyPlan => {
  if (
    metadata !== null &&
    typeof metadata === "object" &&
    !Array.isArray(metadata) &&
    metadata.authMode === "oauth"
  ) {
    return "subscription";
  }
  return "api_key";
};

const flag = (b: boolean): number => (b ? 1 : 0);

/** The effective order. Must match the gateway's `llm_rank`. */
export const compareLlmKeys = (a: RankedKey, b: RankedKey): number =>
  flag(a.position === null) - flag(b.position === null) ||
  (a.position ?? 0) - (b.position ?? 0) ||
  flag(a.plan !== "subscription") - flag(b.plan !== "subscription") ||
  flag(a.shared) - flag(b.shared) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The vault's live keys of one provider: its own, and the organization's
 * shared with it. Enabled or not. With their saved places, sorted.
 */
const readKeys = async (
  client: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
  provider: LlmOrderProvider,
): Promise<RankedKey[]> => {
  const linkedIds = await getServiceLinkHooks().linkedServiceIds(client, {
    organizationId,
    vaultId,
    table: "secret",
  });
  const rows = await client.secret.findMany({
    where: {
      AND: [
        // The organization fences the query in its own WHERE. A vault's own
        // key carries no organization: it is fenced through its vault.
        {
          OR: [
            { scope: "workspace", workspace: { organizationId } },
            { scope: "organization", organizationId },
          ],
        },
        credentialPoolWhere(vaultId, organizationId, linkedIds),
        { type: provider, deletedAt: null },
      ],
    },
    select: {
      id: true,
      name: true,
      scope: true,
      enabled: true,
      metadata: true,
      llmKeyOrder: {
        where: { vaultId, organizationId },
        select: { position: true },
      },
    },
  });
  return rows
    .map((row) => ({
      id: row.id,
      name: row.name,
      plan: planOf(row.metadata),
      shared: row.scope === "organization",
      enabled: row.enabled,
      position: row.llmKeyOrder[0]?.position ?? null,
    }))
    .sort(compareLlmKeys);
};

const toView = (
  provider: LlmOrderProvider,
  keys: RankedKey[],
): LlmKeyOrderView => ({
  provider,
  custom: keys.some((k) => k.position !== null),
  services: keys.map(({ id, name, plan, shared, enabled }) => ({
    id,
    name,
    plan,
    shared,
    enabled,
  })),
});

/** Every provider's order for one vault, each always present. */
export const getLlmKeyOrder = async (
  caller: VaultCaller,
  vaultId: string,
): Promise<LlmKeyOrderView[]> => {
  await assertVaultAccess(caller, vaultId);
  return Promise.all(
    LLM_ORDER_PROVIDERS.map(async (provider) =>
      toView(
        provider,
        await readKeys(db, caller.organizationId, vaultId, provider),
      ),
    ),
  );
};

/**
 * Holds this vault's order of one provider until `tx` ends, so two writes
 * at once run one after the other instead of both inserting and one
 * failing on the key. Each checks its keys against the vault's as they are
 * then: two orders of the same keys both save, the last one kept.
 */
const lockOrder = (
  tx: Prisma.TransactionClient,
  vaultId: string,
  provider: LlmOrderProvider,
) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`llm-key-order:${vaultId}:${provider}`}, 0))`;

/**
 * Saves one provider's order in `tx`. `serviceIds` must be exactly the
 * vault's keys of that provider now, each once: anything else is a stale
 * view (409). The caller checks the vault first.
 */
export const replaceLlmKeyOrderInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
  provider: LlmOrderProvider,
  serviceIds: readonly string[],
): Promise<LlmKeyOrderView> => {
  await lockOrder(tx, vaultId, provider);
  const keys = await readKeys(tx, organizationId, vaultId, provider);
  const current = new Set(keys.map((k) => k.id));
  const asked = new Set(serviceIds);
  if (
    asked.size !== serviceIds.length ||
    asked.size !== current.size ||
    serviceIds.some((id) => !current.has(id))
  ) {
    throw new ServiceError(
      "CONFLICT",
      "The vault's keys changed since this order was read. Reload the order and try again.",
    );
  }
  await clearOrder(tx, organizationId, vaultId, provider);
  await tx.vaultLlmKeyOrder.createMany({
    data: serviceIds.map((secretId, position) => ({
      organizationId,
      vaultId,
      secretId,
      position,
    })),
  });
  return toView(
    provider,
    await readKeys(tx, organizationId, vaultId, provider),
  );
};

/**
 * Drops one provider's saved order in `tx`, back to the default. Removes
 * the rows of every key of that type the vault has a row for, live or not.
 */
export const resetLlmKeyOrderInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
  provider: LlmOrderProvider,
): Promise<number> => {
  await lockOrder(tx, vaultId, provider);
  return clearOrder(tx, organizationId, vaultId, provider);
};

const clearOrder = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
  provider: LlmOrderProvider,
): Promise<number> => {
  const { count } = await tx.vaultLlmKeyOrder.deleteMany({
    where: { vaultId, organizationId, secret: { type: provider } },
  });
  return count;
};
