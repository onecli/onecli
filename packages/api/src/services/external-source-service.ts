import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import {
  checkSourceRef,
  connectSource,
  sourceEntries,
  sourceStatus,
  type SourceCheckResult,
  type SourceEntry,
  type SourceProblem,
  type SourceScope,
} from "../lib/gateway-sources";
import type { AuthContext } from "../providers/types";
import { ServiceError } from "./errors";
import { keysUsingSources } from "./key-source-service";
import {
  isSourceProvider,
  sourceCapabilities,
  type SourceProvider,
} from "./source-providers";
import { isValidSourceRef } from "../validations/source-ref";
import {
  assertVaultAccess,
  type PageSlice,
  type VaultReader,
} from "./vault-service";
import { requireWorkspaceManagement } from "./workspace-management-guard";

// External sources are workspace-only (the model has no org scope columns), so
// this takes a plain workspaceId rather than a TenantScope.
// The table is named `external_sources` (Prisma `VaultConnection`).
export const listExternalSources = async (workspaceId: string) =>
  db.vaultConnection.findMany({
    where: { workspaceId },
    select: {
      id: true,
      provider: true,
      status: true,
      name: true,
      lastConnectedAt: true,
    },
    orderBy: { createdAt: "desc" },
  });

export interface VaultSourceView {
  id: string;
  provider: string;
  /** The name the secret manager gave the pairing, when it gave one. */
  name: string | null;
  status: string;
  lastConnectedAt: Date | null;
  createdAt: Date;
  /** Live keys of the vault whose value comes from this provider. */
  usedBy: number;
}

/**
 * What a source's row says of itself. The pairing data (`connection_data`,
 * sealed) is not in the select, so no caller of this file can answer it.
 */
const sourceSelect = {
  id: true,
  provider: true,
  name: true,
  status: true,
  lastConnectedAt: true,
  createdAt: true,
} satisfies Prisma.VaultConnectionSelect;

type SourceRow = Prisma.VaultConnectionGetPayload<{
  select: typeof sourceSelect;
}>;

const withUsedBy = (
  rows: readonly SourceRow[],
  used: ReadonlyMap<string, number>,
): VaultSourceView[] =>
  rows.map((row) => ({ ...row, usedBy: used.get(row.provider) ?? 0 }));

/**
 * One page of the secret managers paired with one vault, newest first.
 *
 * The vault is checked first, as reading that vault is: `NOT_FOUND` outside
 * the caller's organization, `FORBIDDEN` when they cannot use it. The query
 * then names the vault and the organization again, so a row is read only
 * through the vault it belongs to.
 */
export const listVaultSources = async (
  caller: VaultReader,
  vaultId: string,
  page: PageSlice<Prisma.VaultConnectionWhereInput>,
): Promise<VaultSourceView[]> => {
  await assertVaultAccess(caller, vaultId);
  const rows = await db.vaultConnection.findMany({
    where: {
      AND: [
        page.where,
        {
          workspaceId: vaultId,
          workspace: { organizationId: caller.organizationId },
        },
      ],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: sourceSelect,
  });
  // One count for the whole page, not one per row.
  return withUsedBy(
    rows,
    rows.length
      ? await keysUsingSources(caller.organizationId, vaultId)
      : new Map(),
  );
};

const sourceNotFound = () =>
  new ServiceError("NOT_FOUND", "Secret manager not found.");

/** The vault's source of `provider`, read back through its vault and organization. */
const readSource = async (
  organizationId: string,
  vaultId: string,
  provider: string,
): Promise<VaultSourceView | null> => {
  const row = await db.vaultConnection.findFirst({
    where: { workspaceId: vaultId, provider, workspace: { organizationId } },
    select: sourceSelect,
  });
  if (!row) return null;
  const [view] = withUsedBy(
    [row],
    await keysUsingSources(organizationId, vaultId),
  );
  return view ?? null;
};

/** What a connect sends the gateway, by provider. */
export type SourceConnectInput =
  | {
      provider: Extract<SourceProvider, "onepassword">;
      serviceAccountToken: string;
    }
  | { provider: Extract<SourceProvider, "bitwarden">; pairingCode: string }
  | {
      provider: Extract<SourceProvider, "keepersecurity">;
      method: KeeperConnectMethod;
      value: string;
    };

/**
 * How a Keeper Secrets Manager application is given: its one-time access
 * token, or its config as Keeper exports it (base64) or as JSON.
 */
export const KEEPER_CONNECT_METHODS = [
  "one_time_token",
  "base64",
  "json",
] as const;

export type KeeperConnectMethod = (typeof KEEPER_CONNECT_METHODS)[number];

const connectParams = (input: SourceConnectInput): Record<string, string> => {
  switch (input.provider) {
    case "onepassword":
      return { serviceAccountToken: input.serviceAccountToken };
    case "bitwarden":
      return { pairingCode: input.pairingCode };
    case "keepersecurity":
      return { method: input.method, value: input.value };
  }
};

/**
 * Who may connect `provider` to a vault, settled before anything is
 * written: the vault is checked as reading it is, then that the caller
 * manages it. Names the source a connect would replace, if any.
 */
export const planSourceConnect = async (
  caller: AuthContext,
  vaultId: string,
  provider: SourceConnectInput["provider"],
): Promise<{ scope: SourceScope; replacing: string | null }> => {
  await assertVaultAccess(caller, vaultId);
  await requireWorkspaceManagement(caller, vaultId);
  const { organizationId } = caller;
  const existing = await db.vaultConnection.findFirst({
    where: { workspaceId: vaultId, provider, workspace: { organizationId } },
    select: { id: true },
  });
  return {
    scope: { organizationId, vaultId, provider },
    replacing: existing?.id ?? null,
  };
};

/**
 * Pairs a source as `planSourceConnect` allowed, or replaces the vault's
 * connection of that provider. Only the gateway's call, which the route
 * audits; the source is read back after it.
 */
export const pairVaultSource = async (
  scope: SourceScope,
  input: SourceConnectInput,
): Promise<void> => {
  await connectSource(scope, connectParams(input));
};

/** The source a pairing just wrote, as it now is. */
export const readPairedSource = async (
  scope: SourceScope,
): Promise<VaultSourceView> => {
  const source = await readSource(
    scope.organizationId,
    scope.vaultId,
    scope.provider,
  );
  // The gateway said yes and wrote no row: not an answer about the source.
  if (!source) {
    throw new ServiceError(
      "UNAVAILABLE",
      "The gateway could not be reached. Try again in a moment.",
    );
  }
  return source;
};

/** One source, by id, inside the caller's organization, and its vault. */
const findSource = async (
  organizationId: string,
  sourceId: string,
): Promise<{ vaultId: string; provider: string }> => {
  const row = await db.vaultConnection.findFirst({
    where: { id: sourceId, workspace: { organizationId } },
    select: { workspaceId: true, provider: true },
  });
  if (!row) throw sourceNotFound();
  return { vaultId: row.workspaceId, provider: row.provider };
};

/**
 * A source the caller may manage: `NOT_FOUND` outside their organization,
 * `FORBIDDEN` when they only use its vault. What to name to the gateway.
 */
export const manageableSource = async (
  caller: AuthContext,
  sourceId: string,
): Promise<SourceScope> => {
  const { organizationId } = caller;
  const { vaultId, provider } = await findSource(organizationId, sourceId);
  await assertVaultAccess(caller, vaultId);
  await requireWorkspaceManagement(caller, vaultId);
  return { organizationId, vaultId, provider };
};

export interface SourceLive {
  connected: boolean;
  problem: SourceProblem | null;
}

/**
 * One source of a vault the caller can use, and whether the gateway
 * reaches it now. A gateway that cannot be reached is a problem of the
 * source's, not a failed read.
 */
export const getVaultSource = async (
  caller: AuthContext,
  sourceId: string,
): Promise<{ source: VaultSourceView; live: SourceLive }> => {
  const { organizationId } = caller;
  const { vaultId, provider } = await findSource(organizationId, sourceId);
  await assertVaultAccess(caller, vaultId);
  const source = await readSource(organizationId, vaultId, provider);
  if (!source) throw sourceNotFound();
  const live = await sourceStatus({ organizationId, vaultId, provider }).catch(
    (err: unknown): SourceLive => {
      if (err instanceof ServiceError && err.code === "UNAVAILABLE") {
        return { connected: false, problem: "unavailable" };
      }
      throw err;
    },
  );
  return { source, live };
};

const notSupported = (field: string, message: string) =>
  new ServiceError("UNPROCESSABLE", message, [
    { field, issue: "not_supported", message },
  ]);

/**
 * The entries of a source the caller manages: names, never values. A
 * browse provider lists the level under `parent`, and `search` keeps the
 * names that contain it (any case). A search provider needs `search` and
 * takes no `parent`. All of them, in the gateway's order.
 */
export const listSourceEntries = async (
  caller: AuthContext,
  sourceId: string,
  query: { parent?: string; search?: string },
): Promise<SourceEntry[]> => {
  const scope = await manageableSource(caller, sourceId);
  const can = sourceCapabilities(scope.provider);
  if (can.browse) {
    const entries = await sourceEntries(
      scope,
      query.parent === undefined ? {} : { parent: query.parent },
    );
    if (query.search === undefined) return entries;
    const word = query.search.toLowerCase();
    return entries.filter((entry) => entry.name.toLowerCase().includes(word));
  }
  if (!can.search) {
    throw notSupported(
      "source",
      "This secret manager cannot be browsed or searched.",
    );
  }
  if (query.parent !== undefined) {
    throw notSupported(
      "parent",
      "This secret manager is searched, not browsed.",
    );
  }
  if (query.search === undefined) {
    throw notSupported(
      "search",
      "This secret manager needs a website to search for.",
    );
  }
  return sourceEntries(scope, { search: query.search });
};

/** The check results that say what is wrong with the reference itself. */
type CheckRefusal = Exclude<
  SourceCheckResult,
  "found" | "unavailable" | "rate_limited"
>;

const CHECK_REFUSALS: Record<
  CheckRefusal,
  { code: "UNPROCESSABLE" | "CONFLICT"; message: string }
> = {
  not_found: {
    code: "UNPROCESSABLE",
    message:
      "Nothing was found at that reference, or the secret manager did not allow reading it.",
  },
  not_header_safe: {
    code: "UNPROCESSABLE",
    message: "That value cannot be sent in a request header.",
  },
  invalid_ref: {
    code: "UNPROCESSABLE",
    message: "That reference is not valid for this secret manager.",
  },
  not_connected: {
    code: "CONFLICT",
    message: "This secret manager is not connected to the vault.",
  },
};

/**
 * Whether `ref` reads a usable value from a source the caller manages.
 * A reference that cannot be one is refused before the gateway is asked.
 * The value never leaves the gateway.
 */
export const checkVaultSourceRef = async (
  caller: AuthContext,
  sourceId: string,
  ref: string,
): Promise<void> => {
  const scope = await manageableSource(caller, sourceId);
  const valid =
    isSourceProvider(scope.provider) && isValidSourceRef(scope.provider, ref);
  const result: SourceCheckResult = valid
    ? await checkSourceRef(scope, ref)
    : "invalid_ref";
  if (result === "found") return;
  if (result === "unavailable") {
    throw new ServiceError(
      "UNAVAILABLE",
      "The secret manager could not be reached. Try again in a moment.",
    );
  }
  if (result === "rate_limited") {
    throw new ServiceError(
      "RATE_LIMITED",
      "The secret manager is limiting requests. Try again in a minute.",
    );
  }
  const refusal = CHECK_REFUSALS[result];
  throw new ServiceError(refusal.code, refusal.message, [
    { field: "ref", issue: result, message: refusal.message },
  ]);
};
