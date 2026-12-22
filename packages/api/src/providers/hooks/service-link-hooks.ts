import type { Prisma, PrismaClient } from "@onecli/db";

/**
 * What a build adds for organization services that vaults may use. Shared
 * code asks two things here and never reads the table behind them. A build without the
 * answers leaves the defaults: no service is shared with any vault, and
 * nothing happens when a vault is made.
 *
 * A plain holder rather than an edition slot: every edition reads the same
 * default when the build passes nothing.
 */

/** The caller's client: its transaction when it has one. */
export type ServiceLinkClient = Prisma.TransactionClient | PrismaClient;

export interface LinkedServicesAsk {
  organizationId: string;
  vaultId: string;
  table: "secret" | "connection";
  /** Only these ids. Left out: every service of the table the vault may use. */
  ids?: readonly string[];
}

/** The organization services of both tables one vault may use, by id. */
export interface LinkedServices {
  secretIds: string[];
  connectionIds: string[];
}

export interface LinkedServicesOfVaultsAsk {
  organizationId: string;
  vaultIds: readonly string[];
}

export interface VaultMade {
  organizationId: string;
  vaultId: string;
}

/** A vault's own connection that became the organization's, same row. */
export interface VaultServiceMovedUp {
  organizationId: string;
  /** The vault the connection was in. */
  vaultId: string;
  connectionId: string;
  /** Who moved it. Null when no person is known. */
  userId: string | null;
}

export interface ServiceLinkHooks {
  /**
   * Which organization services of one table this vault may use, by id. Reads
   * through the caller's client, so inside a transaction it sees that
   * transaction. Default: none.
   */
  linkedServiceIds(
    client: ServiceLinkClient,
    ask: LinkedServicesAsk,
  ): Promise<string[]>;
  /**
   * The same answer for many vaults of one organization at once, by vault
   * id, in a number of reads that does not grow with the vaults. A vault
   * that is not the organization's is left out. A build that answers
   * `linkedServiceIds` and not this is asked a vault at a time.
   */
  linkedServiceIdsOfVaults(
    client: ServiceLinkClient,
    ask: LinkedServicesOfVaultsAsk,
  ): Promise<Map<string, LinkedServices>>;
  /**
   * Runs where a vault is made, in the transaction that makes it: throwing
   * here leaves no vault. Default: nothing.
   */
  vaultMade(tx: Prisma.TransactionClient, made: VaultMade): Promise<void>;
  /**
   * Runs where a vault's connection is moved up to the organization, in
   * that transaction, after the row moved. An organization's service
   * reaches a vault only through this build's answers above, so the build
   * records here that the vault it came from still has it, and answers
   * true. Default: false, nothing recorded. The mover must then undo the
   * move: no vault could use the connection again.
   */
  vaultServiceMovedUp(
    tx: Prisma.TransactionClient,
    moved: VaultServiceMovedUp,
  ): Promise<boolean>;
}

const noServiceLinkHooks: ServiceLinkHooks = {
  linkedServiceIds: async () => [],
  linkedServiceIdsOfVaults: async () => new Map(),
  vaultMade: async () => {},
  vaultServiceMovedUp: async () => false,
};

/** Many vaults through the one-vault answer, a vault at a time. */
const aVaultAtATime =
  (
    linkedServiceIds: ServiceLinkHooks["linkedServiceIds"],
  ): ServiceLinkHooks["linkedServiceIdsOfVaults"] =>
  async (client, { organizationId, vaultIds }) => {
    const out = new Map<string, LinkedServices>();
    for (const vaultId of new Set(vaultIds)) {
      const ask = { organizationId, vaultId };
      out.set(vaultId, {
        secretIds: await linkedServiceIds(client, { ...ask, table: "secret" }),
        connectionIds: await linkedServiceIds(client, {
          ...ask,
          table: "connection",
        }),
      });
    }
    return out;
  };

let current: ServiceLinkHooks = noServiceLinkHooks;

/**
 * Installed by `ensureEditionDefaults`, and by tests. A build may answer
 * one question and leave the other at its default. `null` resets.
 */
export const initServiceLinkHooks = (
  hooks: Partial<ServiceLinkHooks> | null,
): void => {
  current = hooks
    ? {
        ...noServiceLinkHooks,
        ...hooks,
        linkedServiceIdsOfVaults:
          hooks.linkedServiceIdsOfVaults ??
          (hooks.linkedServiceIds
            ? aVaultAtATime(hooks.linkedServiceIds)
            : noServiceLinkHooks.linkedServiceIdsOfVaults),
      }
    : noServiceLinkHooks;
};

export const getServiceLinkHooks = (): ServiceLinkHooks => current;
