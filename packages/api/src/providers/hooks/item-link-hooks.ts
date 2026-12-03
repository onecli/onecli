import type { Prisma, PrismaClient } from "@onecli/db";

/**
 * What a build adds for organization items that vaults may use. Shared
 * code asks two things here and never reads the table behind them. A build without the
 * answers leaves the defaults: no item is shared with any vault, and
 * nothing happens when a vault is made.
 *
 * A plain holder rather than an edition slot: every edition reads the same
 * default when the build passes nothing.
 */

/** The caller's client: its transaction when it has one. */
export type ItemLinkClient = Prisma.TransactionClient | PrismaClient;

export interface LinkedItemsAsk {
  organizationId: string;
  vaultId: string;
  table: "secret" | "connection";
  /** Only these ids. Left out: every item of the table the vault may use. */
  ids?: readonly string[];
}

export interface VaultMade {
  organizationId: string;
  vaultId: string;
}

export interface ItemLinkHooks {
  /**
   * Which organization items of one table this vault may use, by id. Reads
   * through the caller's client, so inside a transaction it sees that
   * transaction. Default: none.
   */
  linkedItemIds(client: ItemLinkClient, ask: LinkedItemsAsk): Promise<string[]>;
  /**
   * Runs where a vault is made, in the transaction that makes it: throwing
   * here leaves no vault. Default: nothing.
   */
  vaultMade(tx: Prisma.TransactionClient, made: VaultMade): Promise<void>;
}

const noItemLinkHooks: ItemLinkHooks = {
  linkedItemIds: async () => [],
  vaultMade: async () => {},
};

let current: ItemLinkHooks = noItemLinkHooks;

/**
 * Installed by `ensureEditionDefaults`, and by tests. A build may answer
 * one question and leave the other at its default. `null` resets.
 */
export const initItemLinkHooks = (
  hooks: Partial<ItemLinkHooks> | null,
): void => {
  current = hooks ? { ...noItemLinkHooks, ...hooks } : noItemLinkHooks;
};

export const getItemLinkHooks = (): ItemLinkHooks => current;
