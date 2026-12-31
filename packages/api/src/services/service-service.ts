import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getApp } from "../apps/registry";
import { keyPermissionsOf } from "../apps/key-permissions";
import type { KeyPermissions } from "../apps/key-permissions";
import { extractKeyOwner } from "../lib/connection-display";
import { hostPatternsOf } from "../apps/app-permissions";
import { getAppPermissionDefinition } from "../apps/app-permissions";
import { isLlmProviderId, LLM_PROVIDER_IDS } from "../llm/registry";
import { ServiceError } from "./errors";
import { getServiceLinkHooks } from "../providers/hooks/service-link-hooks";
import {
  KEY_DEFAULT,
  assertLevelsAllowed,
  PERMISSION_SOURCE,
  assertPermissionWrite,
  deleteServicePermissionsInTx,
  servicePermissionsFrom,
  loadVaultPermissionRules,
  summarize,
  VAULT_POLICY_TX_OPTIONS,
  withVaultPolicyTx,
  writeServicePermissionsInTx,
} from "./permission-service";
import { withAuditTx } from "./audit-service";
import type { AuditParams } from "./audit-service";
import type {
  ServicePermissions,
  PermissionService,
  PermissionSummary,
  PermissionWrite,
} from "./permission-service";
import { buildSecretCreate, updateSecret } from "./secret-service";
import { lockScope } from "./policy-service";
import { isPathInjection, isPathSafeValue } from "../validations/secret";
import {
  listVersions,
  restoreVersionInTx,
  versionConfigOf,
  versionSourceOf,
  writeVersionInTx,
} from "./service-version-service";
import type { VersionView } from "./service-version-service";
import {
  askConnectionGrant,
  deleteConnection,
  keepConnectionGrant,
  type AskedGrant,
} from "./connection-service";
import { getConnectionHooks, getResourceHooks } from "../providers";
import { destroyDeletedService } from "./service-retention-service";
import {
  CREDENTIAL_REJECTED,
  keyConnecting,
  SAVE_FAILED,
  serviceConnectReport,
} from "./service-connect-report";
import { assertLlmKeyWorks } from "./llm-key-check";
import type { DeletedServiceRef } from "./service-retention-service";
import type { CreateSecretInput, SecretCreate } from "../validations/secret";
import type { SourceInput } from "../validations/source-ref";
import {
  assertMaySetSource,
  keySourceOf,
  sourceKeyNotMovable,
  type KeySourceView,
} from "./key-source-service";
import type { ManagementCaller } from "./workspace-management-guard";
import { assertVaultAccess } from "./vault-service";
import { firstFreeName } from "../lib/free-name";
import { llmKeyName } from "./free-name";
import { llmKeyLabel } from "./llm-key-label";
import { wakeAfterNewValue } from "./llm-key-rest-service";
import type { VaultCaller, VaultReader } from "./vault-service";

/**
 * Services: a view over today's `Secret` and `AppConnection` rows with one id
 * space. The `/v2` id is the row's own
 * uuid, and a lookup tries both tables inside the organization fence.
 *
 * Zero credentials: the selects below are the only columns these reads
 * ever load. They never name `encryptedValue`, `credentials`,
 * `refreshCiphertext` or `injectionConfig`, so no value or ciphertext can
 * reach an answer, whatever a caller does with the view. A key read from a
 * secret manager shows where (`source`): the reference and the names it
 * was picked by. Only the gateway reads the value. Of an app's `metadata`
 * only the name of its key's user is read, for the page `keyPermissions`
 * links to.
 *
 * Only rows of a vault are services. An organization credential (`scope =
 * 'organization'`, no vault) is in no vault, so the reads for a person do
 * not show it, and its id answers `NOT_FOUND`. One read does show some:
 * `readUsableServices`, for an agent session, adds the organization services
 * the build says are shared with the session's vault.
 */

export const SERVICE_KINDS = ["app", "api_key", "llm_key"] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];

export const SERVICE_STATES = [
  "ready",
  "reauth_required",
  "disconnected",
] as const;
export type ServiceState = (typeof SERVICE_STATES)[number];

export interface ServiceView {
  id: string;
  vaultId: string;
  kind: ServiceKind;
  name: string;
  app: string | null;
  hosts: string[];
  state: ServiceState;
  permissionSummary: PermissionSummary;
  /** The gateway may send it over plain http://. Off by default. */
  allowPlainHttp: boolean;
  createdAt: Date;
  /** When its value was last set (create, a new value, a token refresh). */
  rotatedAt: Date;
  /** When the gateway last injected it, to the hour. Null: never used. */
  lastUsedAt: Date | null;
  /** Off: the gateway ignores it, whatever its permission says. */
  enabled: boolean;
  /** A key's current version (0 for an app, which has none). */
  version: number;
  /** When it was deleted. Null for a live service. */
  deletedAt: Date | null;
  /** Where a key reads its value. Null: a pasted value, or an app. */
  source: KeySourceView | null;
  /** Where what an app's key may do is set, and can be read again from.
   *  Null: a key, an app signed in to, or one that cannot be asked. */
  keyPermissions: KeyPermissions | null;
}

export const secretSelect = {
  id: true,
  workspaceId: true,
  name: true,
  type: true,
  hostPattern: true,
  allowPlainHttp: true,
  createdAt: true,
  rotatedAt: true,
  lastUsedAt: true,
  enabled: true,
  currentVersion: true,
  deletedAt: true,
  valueSource: true,
  sourceRef: true,
  opRef: true,
  // For `metadata.sourceLabel`, the names a source's item was picked by.
  metadata: true,
} satisfies Prisma.SecretSelect;

export const connectionSelect = {
  id: true,
  workspaceId: true,
  provider: true,
  label: true,
  status: true,
  reauthRequiredAt: true,
  allowPlainHttp: true,
  connectedAt: true,
  rotatedAt: true,
  lastUsedAt: true,
  enabled: true,
  deletedAt: true,
  // What it was granted: which tools the connection can use.
  scopes: true,
  // Whose key it is, for `keyPermissions`.
  metadata: true,
} satisfies Prisma.AppConnectionSelect;

export type SecretServiceRow = Prisma.SecretGetPayload<{
  select: typeof secretSelect;
}>;
export type ConnectionServiceRow = Prisma.AppConnectionGetPayload<{
  select: typeof connectionSelect;
}>;

/** A known LLM provider's key is an `llm_key`. Every other secret type is an `api_key`. */
export const secretKind = (type: string): ServiceKind =>
  isLlmProviderId(type) ? "llm_key" : "api_key";

/** An app's hosts: every host its catalog's tools answer on, sorted. */
export const appHosts = (provider: string): string[] => {
  const hosts = new Set<string>();
  for (const group of getAppPermissionDefinition(provider)?.groups ?? []) {
    for (const tool of group.tools) {
      for (const host of hostPatternsOf(tool)) hosts.add(host);
    }
  }
  return [...hosts].sort();
};

/** A host or path pattern with each `*` filled, so it names one real place. */
const filled = (pattern: string): string => pattern.replaceAll("*", "x");

/**
 * A call that stands for the app `provider` in a check: a tool of its own
 * catalogue, with each `*` of its host and path filled. A plain host (no
 * `*`) comes first, then a read tool. An app whose every host has one
 * (Sentry's `*.sentry.io`, a region or a tenant) gets a host its own
 * pattern matches. The gateway maps the call back to the same app, so a
 * check by app is decided as a real call to it would be. Null for an app
 * with no catalogue.
 */
export const appCheckCall = (
  provider: string,
): { method: string; url: string } | null => {
  const tools = (getAppPermissionDefinition(provider)?.groups ?? []).flatMap(
    (group) =>
      group.tools.map((tool) => ({
        tool,
        rank:
          (tool.hostPattern.includes("*") ? 2 : 0) +
          (group.category === "read" ? 0 : 1),
      })),
  );
  const tool = tools.sort((a, b) => a.rank - b.rank)[0]?.tool;
  if (!tool) return null;
  const path = filled(tool.pathPattern);
  return {
    method: tool.method ?? tool.methods?.[0] ?? "GET",
    url: `https://${filled(tool.hostPattern)}${path.startsWith("/") ? path : `/${path}`}`,
  };
};

/** A connection that must sign in again, or that was turned off, is not ready. */
export const connectionState = (row: {
  status: string;
  reauthRequiredAt: Date | null;
}): ServiceState => {
  if (row.reauthRequiredAt !== null) return "reauth_required";
  return row.status === "connected" ? "ready" : "disconnected";
};

export const secretServiceOf = (row: SecretServiceRow): PermissionService => ({
  table: "secret",
  id: row.id,
});

export const connectionServiceOf = (
  row: ConnectionServiceRow,
): PermissionService => ({
  table: "connection",
  id: row.id,
  provider: row.provider,
  scopes: row.scopes,
});

export const secretToService = (
  row: SecretServiceRow,
  vaultId: string,
  permissions: ServicePermissions,
): ServiceView => ({
  id: row.id,
  vaultId,
  kind: secretKind(row.type),
  name: row.name,
  // An LLM key names its provider. A plain API key has no service of its own.
  app: isLlmProviderId(row.type) ? row.type : null,
  hosts: [row.hostPattern],
  // A secret has no sign-in to lose.
  state: "ready",
  permissionSummary: summarize(permissions),
  allowPlainHttp: row.allowPlainHttp,
  createdAt: row.createdAt,
  rotatedAt: row.rotatedAt,
  lastUsedAt: row.lastUsedAt,
  enabled: row.enabled,
  version: row.currentVersion,
  deletedAt: row.deletedAt,
  source: keySourceOf(row),
  keyPermissions: null,
});

export const connectionToService = (
  row: ConnectionServiceRow,
  vaultId: string,
  permissions: ServicePermissions,
): ServiceView => ({
  id: row.id,
  vaultId,
  kind: "app",
  name: row.label ?? getApp(row.provider)?.name ?? row.provider,
  app: row.provider,
  hosts: appHosts(row.provider),
  state: connectionState(row),
  permissionSummary: summarize(permissions, row.provider),
  allowPlainHttp: row.allowPlainHttp,
  // A connection's row has no createdAt: it is made when it connects.
  createdAt: row.connectedAt,
  rotatedAt: row.rotatedAt,
  lastUsedAt: row.lastUsedAt,
  enabled: row.enabled,
  version: 0,
  deletedAt: row.deletedAt,
  source: null,
  keyPermissions: keyPermissionsOf(
    row.provider,
    extractKeyOwner(row.metadata).user,
  ),
});

/** Where a page starts, decoded from the cursor by the route. */
export interface ServicePosition {
  createdAt: Date;
  id: string;
}

const secretAfter = (p: ServicePosition): Prisma.SecretWhereInput => ({
  OR: [
    { createdAt: { lt: p.createdAt } },
    { createdAt: p.createdAt, id: { lt: p.id } },
  ],
});

const connectionAfter = (
  p: ServicePosition,
): Prisma.AppConnectionWhereInput => ({
  OR: [
    { connectedAt: { lt: p.createdAt } },
    { connectedAt: p.createdAt, id: { lt: p.id } },
  ],
});

const newestFirst = (a: ServiceView, b: ServiceView): number =>
  b.createdAt.getTime() - a.createdAt.getTime() ||
  (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** A service with its permissions in full, as the vault's rules give them. */
export interface ServiceWithPermissions {
  view: ServiceView;
  permissions: ServicePermissions;
}

/**
 * The organization services a vault may use besides its own, by table. The
 * ids come from the build's service link hook, and are never trusted alone:
 * each is read again with the organization and the organization scope.
 */
interface SharedIds {
  secretIds: string[];
  connectionIds: string[];
}

/**
 * Which services a list keeps, decided in the query so a page is full of
 * them.
 */
export interface ServiceFilter {
  /** One kind alone. */
  kind?: ServiceKind | null;
  /** Only keys that read their value from this provider. */
  source?: string | null;
}

const readServices = async (
  organizationId: string,
  vaultId: string,
  page: { after: ServicePosition | null; take: number },
  shared: SharedIds | null,
  only: SharedIds | null = null,
  { kind = null, source = null }: ServiceFilter = {},
): Promise<ServiceWithPermissions[]> => {
  const own = {
    workspaceId: vaultId,
    scope: "workspace",
    workspace: { organizationId },
    deletedAt: null,
  };
  // A shared service is an organization's row with no vault of its own. One
  // that is turned off or deleted is not usable: the gateway loads neither.
  const sharedRow = (ids: string[]) => ({
    id: { in: ids },
    scope: "organization",
    organizationId,
    workspaceId: null,
    enabled: true,
    deletedAt: null,
  });
  const secretFence: Prisma.SecretWhereInput =
    shared && shared.secretIds.length > 0
      ? { OR: [own, sharedRow(shared.secretIds)] }
      : own;
  // A shared app is usable only while it is connected: the gateway loads
  // no other. A vault's own app is shown in every state.
  const connectionFence: Prisma.AppConnectionWhereInput =
    shared && shared.connectionIds.length > 0
      ? {
          OR: [
            own,
            { ...sharedRow(shared.connectionIds), status: "connected" },
          ],
        }
      : own;
  // `only`: nothing but these ids, still inside the fence above.
  const secretWhere: Prisma.SecretWhereInput = only
    ? { AND: [secretFence, { id: { in: only.secretIds } }] }
    : secretFence;
  const connectionWhere: Prisma.AppConnectionWhereInput = only
    ? { AND: [connectionFence, { id: { in: only.connectionIds } }] }
    : connectionFence;
  // `kind`: an app is a connection. A key's kind is its type, as
  // `secretKind` says: an LLM provider's is an `llm_key`, every other an
  // `api_key`. `source`: keys only, an app reads from none.
  const llmTypes: string[] = [...LLM_PROVIDER_IDS];
  const secretOfKind: Prisma.SecretWhereInput =
    kind === "llm_key"
      ? { AND: [secretWhere, { type: { in: llmTypes } }] }
      : kind === "api_key"
        ? { AND: [secretWhere, { type: { notIn: llmTypes } }] }
        : secretWhere;
  const secretOfFilter: Prisma.SecretWhereInput = source
    ? { AND: [secretOfKind, { valueSource: source }] }
    : secretOfKind;
  const withApps = (kind === null || kind === "app") && source === null;
  const [secrets, connections, rules] = await Promise.all([
    kind === "app"
      ? []
      : db.secret.findMany({
          where: page.after
            ? { AND: [secretOfFilter, secretAfter(page.after)] }
            : secretOfFilter,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: page.take,
          select: secretSelect,
        }),
    withApps
      ? db.appConnection.findMany({
          where: page.after
            ? { AND: [connectionWhere, connectionAfter(page.after)] }
            : connectionWhere,
          orderBy: [{ connectedAt: "desc" }, { id: "desc" }],
          take: page.take,
          select: connectionSelect,
        })
      : [],
    loadVaultPermissionRules(organizationId, vaultId),
  ]);
  const services: ServiceWithPermissions[] = [
    ...secrets.map((row) => {
      const permissions = servicePermissionsFrom(secretServiceOf(row), rules);
      return { view: secretToService(row, vaultId, permissions), permissions };
    }),
    ...connections.map((row) => {
      const permissions = servicePermissionsFrom(
        connectionServiceOf(row),
        rules,
      );
      return {
        view: connectionToService(row, vaultId, permissions),
        permissions,
      };
    }),
  ];
  return services
    .sort((a, b) => newestFirst(a.view, b.view))
    .slice(0, page.take);
};

/**
 * One vault's own services with their permissions, newest first, `take` at
 * most. Both tables are read from the same position and merged, so the
 * order is total across them. Fenced by the organization in each query. It
 * checks no caller: whoever calls it has already shown the vault is theirs
 * to read. `filter`: see `ServiceFilter`.
 */
export const readVaultServices = (
  organizationId: string,
  vaultId: string,
  page: { after: ServicePosition | null; take: number },
  filter: ServiceFilter = {},
): Promise<ServiceWithPermissions[]> =>
  readServices(organizationId, vaultId, page, null, null, filter);

/**
 * Everything a vault's agent sessions may use: the vault's own services, and the
 * organization services shared with it, in one list and one order. Which
 * services are shared is the build's answer (the service link hook). With no
 * answer none is, and this reads what `readVaultServices` reads. The
 * permissions are the vault's own for every service. It checks no caller.
 * `only`: nothing but these ids, under the same fence and in the same
 * order, so a reader that knows which services it wants reads those and
 * not the whole vault.
 */
export const readUsableServices = async (
  organizationId: string,
  vaultId: string,
  page: { after: ServicePosition | null; take: number },
  only: { secretIds: string[]; connectionIds: string[] } | null = null,
): Promise<ServiceWithPermissions[]> => {
  const hooks = getServiceLinkHooks();
  const ask = { organizationId, vaultId };
  const [secretIds, connectionIds] = await Promise.all([
    hooks.linkedServiceIds(db, {
      ...ask,
      table: "secret",
      ...(only ? { ids: only.secretIds } : {}),
    }),
    hooks.linkedServiceIds(db, {
      ...ask,
      table: "connection",
      ...(only ? { ids: only.connectionIds } : {}),
    }),
  ]);
  return readServices(
    organizationId,
    vaultId,
    page,
    { secretIds, connectionIds },
    only,
  );
};

/**
 * The organization's shared services that any of `vaultIds` may use, by
 * table. The build answers (`getServiceLinkHooks`): none where it has no
 * shared services. The gateway logs a shared service by its own id, so the
 * request log's readers ask for these beside a vault's own.
 */
export const sharedServiceIdsOfVaults = async (
  organizationId: string,
  vaultIds: readonly string[],
): Promise<{ secretIds: string[]; connectionIds: string[] }> => {
  const linked = await getServiceLinkHooks().linkedServiceIdsOfVaults(db, {
    organizationId,
    vaultIds,
  });
  const all = [...linked.values()];
  return {
    secretIds: [...new Set(all.flatMap((l) => l.secretIds))],
    connectionIds: [...new Set(all.flatMap((l) => l.connectionIds))],
  };
};

/**
 * The names of these services, for the request log: only services still live
 * (not deleted) that the caller can use now. That is a service on one of
 * `vaultIds` in `organizationId`, under the same fence as the service list,
 * or an organization service shared with one of those vaults. An id outside
 * that, or deleted, has no entry: the caller learns nothing about it.
 */
export const serviceNamesIn = async (
  organizationId: string,
  vaultIds: readonly string[],
  serviceIds: readonly string[],
): Promise<Map<string, string>> => {
  const ids = [...new Set(serviceIds)];
  if (ids.length === 0 || vaultIds.length === 0) return new Map();
  const fence = {
    id: { in: ids },
    workspaceId: { in: [...vaultIds] },
    scope: "workspace",
    workspace: { organizationId },
    deletedAt: null,
  };
  // A shared service is the organization's row, in no vault: named only when
  // it is shared with a vault the caller can use, and is this organization's.
  const linked = await sharedServiceIdsOfVaults(organizationId, vaultIds);
  const asked = new Set(ids);
  const withShared = (linkedIds: string[]) => {
    const shared = linkedIds.filter((id) => asked.has(id));
    return shared.length === 0
      ? fence
      : {
          OR: [
            fence,
            {
              id: { in: shared },
              scope: "organization",
              organizationId,
              workspaceId: null,
              deletedAt: null,
            },
          ],
        };
  };
  const [secrets, connections] = await Promise.all([
    db.secret.findMany({
      where: withShared(linked.secretIds),
      select: { id: true, name: true },
    }),
    db.appConnection.findMany({
      where: withShared(linked.connectionIds),
      select: { id: true, provider: true, label: true },
    }),
  ]);
  return new Map([
    ...secrets.map((row): [string, string] => [row.id, row.name]),
    ...connections.map((row): [string, string] => [
      row.id,
      row.label ?? getApp(row.provider)?.name ?? row.provider,
    ]),
  ]);
};

/** One vault's services, for a person who may use the vault. */
export const listVaultServices = async (
  caller: VaultReader,
  vaultId: string,
  page: { after: ServicePosition | null; take: number },
  filter: ServiceFilter = {},
): Promise<ServiceView[]> => {
  await assertVaultAccess(caller, vaultId);
  const services = await readVaultServices(
    caller.organizationId,
    vaultId,
    page,
    filter,
  );
  return services.map((service) => service.view);
};

const lastDeletedFirst = (a: ServiceView, b: ServiceView): number =>
  (b.deletedAt?.getTime() ?? 0) - (a.deletedAt?.getTime() ?? 0) ||
  (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

/** Where a page of deleted services starts: the last row's deletion, then id. */
const deletedAfter = (p: ServicePosition) => ({
  OR: [
    { deletedAt: { lt: p.createdAt } },
    { deletedAt: p.createdAt, id: { lt: p.id } },
  ],
});

/**
 * One vault's deleted services (Recently deleted), the last deleted first,
 * `take` at most. Sees deleted rows on purpose: it reads only those. The
 * page position is the deletion time, carried in the cursor's createdAt.
 */
export const listDeletedVaultServices = async (
  caller: VaultCaller,
  vaultId: string,
  page: { after: ServicePosition | null; take: number },
): Promise<ServiceView[]> => {
  await assertVaultAccess(caller, vaultId);
  const fence = {
    workspaceId: vaultId,
    scope: "workspace",
    workspace: { organizationId: caller.organizationId },
    deletedAt: { not: null },
  };
  const where = page.after ? { AND: [fence, deletedAfter(page.after)] } : fence;
  const [secrets, connections, rules] = await Promise.all([
    db.secret.findMany({
      where,
      orderBy: [{ deletedAt: "desc" }, { id: "desc" }],
      take: page.take,
      select: secretSelect,
    }),
    db.appConnection.findMany({
      where,
      orderBy: [{ deletedAt: "desc" }, { id: "desc" }],
      take: page.take,
      select: connectionSelect,
    }),
    loadVaultPermissionRules(caller.organizationId, vaultId),
  ]);
  const services = [
    ...secrets.map((row) =>
      secretToService(
        row,
        vaultId,
        servicePermissionsFrom(secretServiceOf(row), rules),
      ),
    ),
    ...connections.map((row) =>
      connectionToService(
        row,
        vaultId,
        servicePermissionsFrom(connectionServiceOf(row), rules),
      ),
    ),
  ];
  return services.sort(lastDeletedFirst).slice(0, page.take);
};

const serviceNotFound = () =>
  new ServiceError("NOT_FOUND", "Service not found.");

type FoundService =
  | { table: "secret"; row: SecretServiceRow; vaultId: string }
  | { table: "connection"; row: ConnectionServiceRow; vaultId: string };

/**
 * Finds a service by id in either table, inside the caller's organization,
 * and checks they may use its vault. `NOT_FOUND` outside the organization
 * or outside every vault, `FORBIDDEN` for a vault they cannot use.
 */
const findService = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<FoundService> => {
  const fence = {
    id: serviceId,
    scope: "workspace",
    workspace: { organizationId: caller.organizationId },
    deletedAt: null,
  };
  const [secret, connection] = await Promise.all([
    db.secret.findFirst({ where: fence, select: secretSelect }),
    db.appConnection.findFirst({ where: fence, select: connectionSelect }),
  ]);
  let found: FoundService | null = null;
  if (secret?.workspaceId) {
    found = { table: "secret", row: secret, vaultId: secret.workspaceId };
  } else if (connection?.workspaceId) {
    found = {
      table: "connection",
      row: connection,
      vaultId: connection.workspaceId,
    };
  }
  if (!found) throw serviceNotFound();
  await assertVaultAccess(caller, found.vaultId);
  return found;
};

const permissionsOf = async (
  caller: VaultCaller,
  found: FoundService,
): Promise<ServicePermissions> => {
  const rules = await loadVaultPermissionRules(
    caller.organizationId,
    found.vaultId,
  );
  return servicePermissionsFrom(
    found.table === "secret"
      ? secretServiceOf(found.row)
      : connectionServiceOf(found.row),
    rules,
  );
};

export const getService = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<ServiceView> => {
  const found = await findService(caller, serviceId);
  const permissions = await permissionsOf(caller, found);
  return found.table === "secret"
    ? secretToService(found.row, found.vaultId, permissions)
    : connectionToService(found.row, found.vaultId, permissions);
};

export const getServicePermissions = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<ServicePermissions> =>
  permissionsOf(caller, await findService(caller, serviceId));

// ── Writes ───────────────────────────────────────────────────────────────────
//
// Keys only: an app is connected through its sign-in flow,
// never by a value posted here. Every write that changes what the gateway
// does runs under the vault's policy lock and republishes it
// (`withVaultPolicyTx`). The caller flushes the gateway (`withAudit`).

/**
 * A key's value as a write gives it: pasted, or read at request time from
 * an item in a secret manager connected to the key's vault.
 */
export type KeyValueInput =
  | { value: string; source?: undefined }
  | { source: SourceInput; value?: undefined };

/** The keys `/v2` can make: an API key, or an LLM provider's key. */
export type KeyServiceInput = (
  | {
      kind: "api_key";
      name: string;
      hostPattern: string;
      pathPattern?: string;
      injectionConfig?: CreateSecretInput["injectionConfig"];
    }
  | {
      kind: "llm_key";
      /** Left out, the API names it (`keyNameToPick`). */
      name?: string;
      provider: "anthropic" | "openai";
    }
) &
  KeyValueInput;

/**
 * Who writes a key: someone who may use its vault, and for a source,
 * manage it too (`assertMaySetSource`).
 */
type KeyWriter = VaultCaller & ManagementCaller;

/**
 * The name the API gives a key sent without one, to start from: an LLM key
 * goes by its kind and what its provider says of it (`llmKeyName`,
 * `llmKeyLabel`): "Claude account (ada@example.com)", then "Claude account
 * (ada@example.com) 2"..., or "Claude account" when the provider says
 * nothing. Null: the caller named it, and that name is the one checked. A
 * key read from a source is named as an API key: there is no value to tell
 * a sign-in by, or to ask about.
 */
export const keyNameToPick = async (
  input: KeyServiceInput,
): Promise<string | null> => {
  if (input.kind !== "llm_key" || input.name !== undefined) return null;
  const label =
    input.value === undefined
      ? null
      : await llmKeyLabel(input.provider, input.value);
  return llmKeyName(input.provider, input.value ?? "", label);
};

const LLM_HOSTS = {
  anthropic: "api.anthropic.com",
  openai: "api.openai.com",
} as const;

/**
 * The stored form of a `/v2` key: the same for a vault's key and a shared
 * key. An LLM key sent without a name is named by its kind here, and the
 * create puts the name it picks (`keyNameToPick`) in its place.
 */
export const toSecretInput = (input: KeyServiceInput): SecretCreate => {
  const given = input.source
    ? { source: input.source }
    : { value: input.value };
  return input.kind === "api_key"
    ? {
        name: input.name,
        type: "generic",
        ...given,
        hostPattern: input.hostPattern,
        pathPattern: input.pathPattern,
        injectionConfig: input.injectionConfig,
      }
    : {
        name: input.name ?? llmKeyName(input.provider, input.value ?? ""),
        type: input.provider,
        ...given,
        hostPattern: LLM_HOSTS[input.provider],
        injectionConfig: null,
      };
};

/** Another service of this name in the vault (a key's name, an app's label). */
const assertNameFree = async (
  tx: Prisma.TransactionClient,
  vaultId: string,
  name: string,
  except: string,
): Promise<void> => {
  // A deleted service holds no name.
  const fence = { workspaceId: vaultId, scope: "workspace", deletedAt: null };
  const [secret, connection] = await Promise.all([
    tx.secret.findFirst({
      where: { ...fence, name, NOT: { id: except } },
      select: { id: true },
    }),
    tx.appConnection.findFirst({
      where: { ...fence, label: name, NOT: { id: except } },
      select: { id: true },
    }),
  ]);
  if (secret || connection) {
    throw new ServiceError(
      "CONFLICT",
      "The vault already holds a service with this name.",
    );
  }
};

/** The names in the vault that start with `base`, for `firstFreeName`. */
const vaultNamesFrom = async (
  tx: Prisma.TransactionClient,
  vaultId: string,
  base: string,
): Promise<Set<string>> => {
  const fence = { workspaceId: vaultId, scope: "workspace", deletedAt: null };
  const [secrets, connections] = await Promise.all([
    tx.secret.findMany({
      where: { ...fence, name: { startsWith: base } },
      select: { name: true },
    }),
    tx.appConnection.findMany({
      where: { ...fence, label: { startsWith: base } },
      select: { label: true },
    }),
  ]);
  return new Set([
    ...secrets.map((secret) => secret.name),
    ...connections.flatMap((connection) =>
      connection.label === null ? [] : [connection.label],
    ),
  ]);
};

/**
 * The audit row of a key write. Given, the row is written in the write's
 * own transaction (`withAuditTx`): no row, no write.
 */
export type AuditOf<T> = (result: T) => AuditParams;

/**
 * What a sign-in adds to a new key's row, next to what the value gives
 * it: its OAuth metadata and the sealed refresh token. Computed from the
 * row's id (known before the insert, so a cell can be sealed for it) and
 * written on the same insert.
 */
export type KeyServiceExtras = (
  secretId: string,
) => Promise<
  Pick<Prisma.SecretUncheckedCreateInput, "metadata" | "refreshCiphertext">
>;

/**
 * Writes a built key into a vault with its default permission (always
 * allow) and its first version. The caller holds the vault's policy lock
 * (`withVaultPolicyTx`) and has checked the vault. Returns the service's id
 * and the name it kept. With `pickName`, the key's name is where the API
 * starts (`keyNameToPick`) and the first free one is taken; without, its
 * name must be free.
 */
export const insertKeyServiceInTx = async (
  tx: Prisma.TransactionClient,
  vault: { organizationId: string; vaultId: string },
  key: Awaited<ReturnType<typeof buildSecretCreate>>,
  userId: string,
  { pickName = false }: { pickName?: boolean } = {},
): Promise<{ id: string; name: string }> => {
  const { organizationId, vaultId } = vault;
  const asked = String(key.data.name);
  const name = pickName
    ? firstFreeName(asked, await vaultNamesFrom(tx, vaultId, asked))
    : asked;
  if (!pickName) await assertNameFree(tx, vaultId, name, "");
  const row = await tx.secret.create({
    data: { ...key.data, name },
    select: { id: true },
  });
  await writeServicePermissionsInTx(
    tx,
    organizationId,
    vaultId,
    { table: "secret", id: row.id },
    KEY_DEFAULT,
    userId,
  );
  await writeVersionInTx(
    tx,
    // Made in this transaction: nobody can have moved it yet.
    { secretId: row.id, organizationId, fence: null },
    key.plaintext,
    versionConfigOf(key.data),
    userId,
  );
  return { id: row.id, name };
};

/**
 * Makes a key in a vault the caller can use, and its default permission
 * (always allow), in one transaction. A key read from a source is for who
 * manages the vault, from a source it has connected. The answer is the
 * service, never the value.
 */
export const createKeyService = async (
  caller: KeyWriter,
  vaultId: string,
  input: KeyServiceInput,
  extras?: KeyServiceExtras,
  audit?: AuditOf<{ id: string; name: string }>,
): Promise<ServiceView> => {
  await assertVaultAccess(caller, vaultId);
  // Pointing a key at an item is reading that item through the gateway.
  if (input.source) {
    await assertMaySetSource(caller, vaultId, input.source.provider);
  }
  const secretInput = toSecretInput(input);
  const report = serviceConnectReport({
    userId: caller.userId,
    vaultId,
    service: keyConnecting(secretInput),
  });
  // The create hook `/v1` and a restore ask, so a limit put there holds on
  // every way to add a key. After the vault check: a caller who cannot use
  // the vault learns nothing of the plan.
  await report.during(SAVE_FAILED, () =>
    getResourceHooks().beforeCreateSecret(caller.organizationId),
  );
  // Checked and encrypted before the transaction, by the same code `/v1`
  // uses. Nothing is written until the transaction.
  const built = await report.during(SAVE_FAILED, () =>
    buildSecretCreate({ workspaceId: vaultId }, secretInput),
  );
  // Asked of the provider at once: whether a pasted LLM key works, and
  // what to call it when it came without a name. A sign-in's token
  // (`extras`) came from the provider just now, so it is not checked. A
  // source's value is read only by the gateway.
  const { value } = input;
  const [picked] = await Promise.all([
    keyNameToPick(input),
    input.kind === "llm_key" && value !== undefined && !extras
      ? report.during(CREDENTIAL_REJECTED, () =>
          assertLlmKeyWorks(input.provider, value.trim()),
        )
      : undefined,
  ]);
  const key = {
    ...built,
    data: {
      ...built.data,
      ...(picked === null ? {} : { name: picked }),
      ...(extras
        ? await report.during(SAVE_FAILED, () => extras(String(built.data.id)))
        : {}),
    },
  };
  const insert = (tx: Prisma.TransactionClient) =>
    withVaultPolicyTx(
      vaultId,
      caller.userId,
      // The id and the name kept (a picked name may differ), for the audit.
      (inner) =>
        insertKeyServiceInTx(
          inner,
          { organizationId: caller.organizationId, vaultId },
          key,
          caller.userId,
          { pickName: picked !== null },
        ),
      [],
      tx,
    );
  // The insert publishes the vault's draft, so it keeps the vault policy
  // transaction's limits, with or without its audit row.
  const made = await report.during(SAVE_FAILED, () =>
    audit
      ? withAuditTx(insert, audit, VAULT_POLICY_TX_OPTIONS)
      : db.$transaction(insert, VAULT_POLICY_TX_OPTIONS),
  );
  report.connected();
  return getService(caller, made.id);
};

/**
 * `If-Match` in a write's own `where`: a key whose version moved since the
 * caller read it is not matched, so a value replaced after the first check
 * still stops the write. An app has no versions, so it gets no clause.
 */
const atVersion = (ifVersion: number | undefined) =>
  ifVersion === undefined ? {} : { currentVersion: ifVersion };

/** Why a fenced write matched no row: the version moved (409), else gone. */
const staleOrGone = async (
  caller: VaultCaller,
  serviceId: string,
  ifVersion: number | undefined,
): Promise<ServiceError> => {
  if (ifVersion !== undefined) {
    await assertServiceVersion(caller, serviceId, ifVersion);
  }
  return serviceNotFound();
};

/**
 * Renames a service: a key's name, an app's label. Under the vault's lock,
 * as a create, a restore and a move are: no index holds a name in a vault,
 * so the check and the write must not run beside another writer of names.
 * No rule changes, so nothing is published.
 */
export const renameService = async (
  caller: VaultCaller,
  serviceId: string,
  name: string,
  ifVersion?: number,
): Promise<ServiceView> => {
  const found = await findService(caller, serviceId);
  await db.$transaction(async (tx) => {
    await lockScope(tx, { scope: "workspace", workspaceId: found.vaultId });
    await assertNameFree(tx, found.vaultId, name, serviceId);
    // Fenced in the write too: the row must still be in the vault the
    // caller was checked against, in the caller's organization.
    const where = {
      id: serviceId,
      workspaceId: found.vaultId,
      scope: "workspace",
      workspace: { organizationId: caller.organizationId },
    };
    const { count } =
      found.table === "secret"
        ? await tx.secret.updateMany({
            where: { ...where, ...atVersion(ifVersion) },
            data: { name },
          })
        : await tx.appConnection.updateMany({ where, data: { label: name } });
    if (count === 0) throw await staleOrGone(caller, serviceId, ifVersion);
  });
  return getService(caller, serviceId);
};

/**
 * Turns the plain http setting on or off for a vault service: the
 * gateway then may, or may not, send it over http://. Anyone who may use
 * the vault may change it, as on `/v1` for a workspace's own row. Only
 * vault services are reached here (the find is fenced on `scope: "workspace"`).
 */
export const setServicePlainHttp = async (
  caller: VaultCaller,
  serviceId: string,
  allowPlainHttp: boolean,
  ifVersion?: number,
): Promise<ServiceView> => {
  // A vault the caller cannot use reads as no such service: the answer never
  // says that a service exists (403 would).
  const found = await findService(caller, serviceId).catch((error: unknown) => {
    if (error instanceof ServiceError && error.code === "FORBIDDEN")
      throw serviceNotFound();
    throw error;
  });
  // Fenced in the write too: the row must still be in the vault the
  // caller was checked against, in the caller's organization.
  const where = {
    id: serviceId,
    workspaceId: found.vaultId,
    scope: "workspace",
    workspace: { organizationId: caller.organizationId },
  };
  const { count } =
    found.table === "secret"
      ? await db.secret.updateMany({
          where: { ...where, ...atVersion(ifVersion) },
          data: { allowPlainHttp },
        })
      : await db.appConnection.updateMany({ where, data: { allowPlainHttp } });
  if (count === 0) throw await staleOrGone(caller, serviceId, ifVersion);
  return getService(caller, serviceId);
};

/**
 * Turns a service on or off for agent sessions. Off is a pause, not a permission:
 * the gateway ignores the service whatever its permission says, and requests
 * to its hosts go out with no credential. Anyone who may use the vault may
 * change it. A vault the caller cannot use reads as no such service.
 */
export const setServiceEnabled = async (
  caller: VaultCaller,
  serviceId: string,
  enabled: boolean,
  ifVersion?: number,
): Promise<ServiceView> => {
  const found = await findService(caller, serviceId).catch((error: unknown) => {
    if (error instanceof ServiceError && error.code === "FORBIDDEN")
      throw serviceNotFound();
    throw error;
  });
  // Fenced in the write too: the row must still be in the vault the
  // caller was checked against, in the caller's organization.
  const where = {
    id: serviceId,
    workspaceId: found.vaultId,
    scope: "workspace",
    workspace: { organizationId: caller.organizationId },
  };
  const { count } =
    found.table === "secret"
      ? await db.secret.updateMany({
          where: { ...where, ...atVersion(ifVersion) },
          data: { enabled },
        })
      : await db.appConnection.updateMany({ where, data: { enabled } });
  if (count === 0) throw await staleOrGone(caller, serviceId, ifVersion);
  return getService(caller, serviceId);
};

/**
 * Moves a key to another vault the caller can use: in one
 * transaction under both vaults' locks, its permission rules on the old
 * vault go, the row moves, and the defaults are written on the new vault.
 * Both vaults republish. The caller flushes both from the gateway.
 */
export const moveService = async (
  caller: VaultCaller,
  serviceId: string,
  toVaultId: string,
  ifVersion: number | undefined,
): Promise<{ service: ServiceView; fromVaultId: string }> => {
  const found = await findService(caller, serviceId);
  if (found.table === "connection") {
    // A connection carries a sign-in, copies and app settings tied to its
    // vault, so it cannot be moved.
    throw new ServiceError(
      "UNPROCESSABLE",
      "Apps cannot be moved. Connect the app again in the other vault.",
    );
  }
  // Its source is connected to this vault only.
  if (found.row.valueSource !== "inline") throw sourceKeyNotMovable();
  // The target is checked like any vault: 404 outside the organization,
  // 403 when the caller cannot use it.
  await assertVaultAccess(caller, toVaultId);
  const fromVaultId = found.vaultId;
  if (toVaultId === fromVaultId) {
    return { service: await getService(caller, serviceId), fromVaultId };
  }
  const service: PermissionService = { table: "secret", id: serviceId };
  await withVaultPolicyTx(
    toVaultId,
    caller.userId,
    async (tx) => {
      await assertNameFree(tx, toVaultId, found.row.name, serviceId);
      // A custom rule that names the key would follow it to a
      // vault it does not belong to. Removing just its target would widen
      // it (a rule with no target matches everything), so refuse instead.
      const other = await tx.policyRuleV2.findFirst({
        where: {
          status: "draft",
          NOT: { source: PERMISSION_SOURCE, workspaceId: fromVaultId },
          // Fenced like every query, though the key is already fenced.
          OR: [
            { workspace: { organizationId: caller.organizationId } },
            { organizationId: caller.organizationId },
          ],
          targets: { some: { secretId: serviceId } },
        },
        select: { id: true },
      });
      if (other) {
        throw new ServiceError(
          "CONFLICT",
          "A policy rule names this key. Remove it from the rule first.",
        );
      }
      await deleteServicePermissionsInTx(tx, fromVaultId, service);
      const { count } = await tx.secret.updateMany({
        where: {
          id: serviceId,
          workspaceId: fromVaultId,
          scope: "workspace",
          workspace: { organizationId: caller.organizationId },
          // Checked again in the write itself: a value replaced meanwhile
          // may have made it a source key.
          valueSource: "inline",
          ...atVersion(ifVersion),
        },
        data: { workspaceId: toVaultId },
      });
      if (count === 0) {
        const now = await tx.secret.findFirst({
          where: {
            id: serviceId,
            workspaceId: fromVaultId,
            workspace: { organizationId: caller.organizationId },
            deletedAt: null,
          },
          select: { valueSource: true },
        });
        if (now && now.valueSource !== "inline") throw sourceKeyNotMovable();
        throw await staleOrGone(caller, serviceId, ifVersion);
      }
      // A session lists services of its own vault only. The key left that
      // vault, so it leaves the lists of the sessions there, in this write.
      // On the new vault no session has it until someone adds it.
      await tx.agentSessionAccess.deleteMany({
        where: { organizationId: caller.organizationId, secretId: serviceId },
      });
      await writeServicePermissionsInTx(
        tx,
        caller.organizationId,
        toVaultId,
        service,
        KEY_DEFAULT,
        caller.userId,
      );
    },
    [fromVaultId],
  );
  return { service: await getService(caller, serviceId), fromVaultId };
};

/**
 * Deletes a service softly: it leaves every read at once (the gateway, lists,
 * counts) and stays restorable until the daily job destroys it.
 * Its permission rules stay: a rule naming a deleted service resolves to
 * nothing, and a restore brings the service back with the access it had. A
 * key is marked in its vault's policy transaction. An app goes through the
 * connection delete (its copies get their own key first).
 */
export const deleteService = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<{
  id: string;
  name: string;
  vaultId: string;
  kind: ServiceKind;
}> => {
  const found = await findService(caller, serviceId);
  const vaultId = found.vaultId;
  if (found.table === "secret") {
    await withVaultPolicyTx(vaultId, caller.userId, async (tx) => {
      const { count } = await tx.secret.updateMany({
        where: {
          id: serviceId,
          workspaceId: vaultId,
          scope: "workspace",
          workspace: { organizationId: caller.organizationId },
          deletedAt: null,
        },
        data: { deletedAt: new Date() },
      });
      if (count === 0) throw serviceNotFound();
    });
    return {
      id: serviceId,
      name: found.row.name,
      vaultId,
      kind: secretKind(found.row.type),
    };
  }
  await deleteConnection({ workspaceId: vaultId }, serviceId);
  return {
    id: serviceId,
    name: found.row.label ?? found.row.provider,
    vaultId,
    kind: "app",
  };
};

/**
 * A deleted service, by id, inside the caller's organization, in a vault they
 * may use. Sees deleted rows on purpose: only a restore reads it.
 */
const findDeletedService = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<FoundService> => {
  const fence = {
    id: serviceId,
    scope: "workspace",
    workspace: { organizationId: caller.organizationId },
    deletedAt: { not: null },
  };
  const [secret, connection] = await Promise.all([
    db.secret.findFirst({ where: fence, select: secretSelect }),
    db.appConnection.findFirst({ where: fence, select: connectionSelect }),
  ]);
  let found: FoundService | null = null;
  if (secret?.workspaceId) {
    found = { table: "secret", row: secret, vaultId: secret.workspaceId };
  } else if (connection?.workspaceId) {
    found = {
      table: "connection",
      row: connection,
      vaultId: connection.workspaceId,
    };
  }
  if (!found) throw serviceNotFound();
  await assertVaultAccess(caller, found.vaultId);
  return found;
};

/**
 * Destroys a deleted service for good, with its versions and permission
 * rules, audited DESTROY with its id and name by the caller. The caller
 * must be able to use its vault. A live service answers 409: delete it first,
 * so a destroy never skips "Recently deleted".
 */
export const destroyService = async (
  caller: VaultCaller & { userEmail: string },
  serviceId: string,
): Promise<DeletedServiceRef> => {
  let found: FoundService;
  try {
    found = await findDeletedService(caller, serviceId);
  } catch (e) {
    if (e instanceof ServiceError && e.code === "NOT_FOUND") {
      // A live service of this organization: say so, never for another's.
      await findService(caller, serviceId);
      throw new ServiceError(
        "CONFLICT",
        "Delete this service first. It can then be destroyed from Recently deleted.",
      );
    }
    throw e;
  }
  const ref: DeletedServiceRef = {
    table: found.table,
    id: serviceId,
    vaultId: found.vaultId,
    organizationId: caller.organizationId,
    name:
      found.table === "secret"
        ? found.row.name
        : (found.row.label ?? found.row.provider),
  };
  const done = await destroyDeletedService(ref, {
    kind: "user",
    userId: caller.userId,
    userEmail: caller.userEmail,
  });
  // Gone between the read and the write: another destroy got there first.
  if (!done) throw serviceNotFound();
  return ref;
};

/**
 * Brings a deleted service back, with the permissions it had (they were never
 * removed). Refused with 409 when a live service of its vault took its name
 * since, and by the plan's quota like a create. Answers the service.
 */
export const restoreService = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<ServiceView> => {
  const found = await findDeletedService(caller, serviceId);
  const vaultId = found.vaultId;
  // A restore goes through the create hooks, so any later limit applies to
  // it too.
  if (found.table === "secret") {
    await getResourceHooks().beforeCreateSecret(caller.organizationId);
  } else {
    await getConnectionHooks().beforeCreate(caller.organizationId);
  }
  await withVaultPolicyTx(vaultId, caller.userId, async (tx) => {
    const name =
      found.table === "secret"
        ? found.row.name
        : (found.row.label ?? found.row.provider);
    await assertNameFree(tx, vaultId, name, serviceId).catch((e: unknown) => {
      if (e instanceof ServiceError && e.code === "CONFLICT") {
        throw new ServiceError(
          "CONFLICT",
          `This vault already holds a service named "${name}". Rename it, then restore.`,
        );
      }
      throw e;
    });
    const where = {
      id: serviceId,
      workspaceId: vaultId,
      scope: "workspace",
      workspace: { organizationId: caller.organizationId },
      deletedAt: { not: null },
    };
    const { count } =
      found.table === "secret"
        ? await tx.secret.updateMany({ where, data: { deletedAt: null } })
        : await tx.appConnection.updateMany({
            where,
            data: { deletedAt: null },
          });
    if (count === 0) throw serviceNotFound();
  });
  return getService(caller, serviceId);
};

/**
 * Replaces a service's permissions on its vault: every permission rule that
 * targets it goes, and the new ones are written, then the vault
 * republishes. `service: null` with no tools leaves none.
 */
export const putServicePermissions = async (
  caller: VaultCaller,
  serviceId: string,
  write: PermissionWrite,
): Promise<{ permissions: ServicePermissions; vaultId: string }> => {
  const found = await findService(caller, serviceId);
  const service =
    found.table === "secret"
      ? secretServiceOf(found.row)
      : connectionServiceOf(found.row);
  assertPermissionWrite(service, write);
  await assertLevelsAllowed(
    caller.organizationId,
    found.vaultId,
    service,
    write,
  );
  await withVaultPolicyTx(found.vaultId, caller.userId, async (tx) => {
    await deleteServicePermissionsInTx(tx, found.vaultId, service);
    await writeServicePermissionsInTx(
      tx,
      caller.organizationId,
      found.vaultId,
      service,
      write,
      caller.userId,
    );
  });
  return {
    permissions: await getServicePermissions(caller, serviceId),
    vaultId: found.vaultId,
  };
};

/** What a service's app said its key may do, to keep (`keepAskedPermissions`). */
export interface AskedPermissions {
  serviceId: string;
  vaultId: string;
  asked: AskedGrant;
}

/**
 * The services whose app is being asked right now, by this server. Each
 * question is a call to the app with the customer's own key, so a second
 * one for the same service waits its turn: it is refused, not queued.
 * Per server: two servers can each ask once at the same time.
 */
const beingAsked = new Set<string>();

/**
 * Asks a service's app again what its key may do. For an app whose
 * permissions are set at the app itself and read from it: a person changes
 * them there, then asks here. Nothing is kept yet, and no level is changed.
 */
export const askServicePermissions = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<AskedPermissions> => {
  const found = await findService(caller, serviceId);
  if (beingAsked.has(serviceId)) {
    throw new ServiceError(
      "RATE_LIMITED",
      "This key's permissions are being read. Try again in a moment.",
    );
  }
  beingAsked.add(serviceId);
  let asked: Awaited<ReturnType<typeof askConnectionGrant>>;
  try {
    asked =
      found.table === "connection"
        ? await askConnectionGrant({ workspaceId: found.vaultId }, serviceId)
        : "unreadable";
  } finally {
    beingAsked.delete(serviceId);
  }
  if (asked === "unreadable") {
    throw new ServiceError(
      "UNPROCESSABLE",
      "This service's permissions are not read from its app.",
    );
  }
  if (asked === "no_answer") {
    throw new ServiceError(
      "UNAVAILABLE",
      "The app did not say what this key may do. Nothing was changed.",
    );
  }
  return { serviceId, vaultId: found.vaultId, asked };
};

/**
 * Keeps what the app said, in the caller's transaction. False when the
 * key was replaced or the service removed while the app was being asked:
 * nothing is kept then.
 */
export const keepAskedPermissions = (
  tx: Prisma.TransactionClient,
  { serviceId, vaultId, asked }: AskedPermissions,
): Promise<boolean> =>
  keepConnectionGrant(tx, { workspaceId: vaultId }, serviceId, asked);

/** A key the caller may edit, for its versions. An app has none (422). */
const findKey = async (caller: VaultCaller, serviceId: string) => {
  const found = await findService(caller, serviceId).catch((error: unknown) => {
    if (error instanceof ServiceError && error.code === "FORBIDDEN")
      throw serviceNotFound();
    throw error;
  });
  if (found.table !== "secret") {
    throw new ServiceError(
      "UNPROCESSABLE",
      "An app has no versions: its sign-in is renewed, not edited.",
    );
  }
  return found;
};

/** A key's versions, newest first. Never a value. */
export const listServiceVersions = async (
  caller: VaultCaller,
  serviceId: string,
): Promise<VersionView[]> => {
  await findKey(caller, serviceId);
  return listVersions(caller.organizationId, serviceId);
};

/**
 * Puts a key's version `n` back as a new version. The same rights as an
 * edit: anyone who may use the vault. A version read from a source puts
 * its reference back, never a value: as setting a source, that is for who
 * manages the vault, while the vault has that source connected.
 */
export const restoreServiceVersion = async (
  caller: KeyWriter,
  serviceId: string,
  n: number,
  audit?: AuditOf<{ vaultId: string; fromVersion: number; version: number }>,
): Promise<{
  service: ServiceView;
  fromVersion: number;
  version: number;
  restoredCreatedAt: Date;
}> => {
  const found = await findKey(caller, serviceId);
  const source = await versionSourceOf(caller.organizationId, serviceId, n);
  if (source) await assertMaySetSource(caller, found.vaultId, source.provider);
  const restore = (tx: Prisma.TransactionClient) =>
    restoreVersionInTx(
      tx,
      {
        secretId: serviceId,
        organizationId: caller.organizationId,
        scope: { workspaceId: found.vaultId },
        type: found.row.type,
      },
      n,
      caller.userId,
    );
  const restored = await (audit
    ? withAuditTx(restore, (r) =>
        audit({ vaultId: found.vaultId, fromVersion: n, version: r.version }),
      )
    : db.$transaction(restore));
  await wakeAfterNewValue(
    { organizationId: caller.organizationId },
    serviceId,
    found.row.type,
  );
  return {
    service: await getService(caller, serviceId),
    fromVersion: n,
    version: restored.version,
    restoredCreatedAt: restored.restoredCreatedAt,
  };
};

/**
 * Sets a key's value: a new version, sealed for the key's own row and for
 * the version row, and `rotatedAt` now. The same rights as an edit: anyone
 * who may use the vault. Pointing it at an item in a source instead is for
 * who manages the vault (`assertMaySetSource`). `expected` is the version
 * the caller read; a newer one answers 409 and nothing is written. Never
 * logs or returns the value.
 */
export const replaceServiceValue = async (
  caller: KeyWriter,
  serviceId: string,
  input: KeyValueInput,
  expected: number,
  audit?: AuditOf<{ vaultId: string; fromVersion: number; version: number }>,
): Promise<{ vaultId: string; fromVersion: number; version: number }> => {
  // Fences the organization, vault-scoped keys only, and the caller's
  // vault: everything after this runs only for a key they may use.
  const found = await findKey(caller, serviceId);
  const owner = await db.secret.findFirst({
    where: { id: serviceId, workspaceId: found.vaultId, deletedAt: null },
    select: { injectionConfig: true, workspaceId: true },
  });
  if (!owner?.workspaceId) throw serviceNotFound();
  if (input.source) {
    await assertMaySetSource(caller, owner.workspaceId, input.source.provider);
  } else if (
    // updateSecret checks a path value only beside a new injection config.
    // Fixed words: the value is never quoted back. A source's value is
    // checked by the gateway, which sends none that a path cannot carry.
    isPathInjection(owner.injectionConfig) &&
    !isPathSafeValue(input.value.trim())
  ) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "This key is sent in the URL path, so its value cannot hold / ? # % spaces or control characters.",
    );
  }
  const done = {
    vaultId: found.vaultId,
    fromVersion: expected,
    version: expected + 1,
  };
  try {
    await updateSecret(
      // The key's own owner, from its row, never a vault id from the URL.
      { workspaceId: owner.workspaceId },
      serviceId,
      input,
      {
        userId: caller.userId,
        ifVersion: expected,
        audit: audit && (() => audit(done)),
      },
    );
  } catch (error) {
    if (error instanceof ServiceError && error.code === "BAD_REQUEST") {
      throw new ServiceError("UNPROCESSABLE", "Enter a value.");
    }
    if (error instanceof ServiceError && error.code === "NOT_FOUND") {
      throw serviceNotFound();
    }
    throw error;
  }
  return done;
};

/**
 * Check and set: the caller read the service at version `expected`. A key
 * that has a newer one answers 409. An app has no versions, so any value
 * but 0 is stale for it.
 */
export const assertServiceVersion = async (
  caller: VaultCaller,
  serviceId: string,
  expected: number,
): Promise<void> => {
  const found = await findService(caller, serviceId).catch((error: unknown) => {
    if (error instanceof ServiceError && error.code === "FORBIDDEN")
      throw serviceNotFound();
    throw error;
  });
  const current =
    found.table === "secret"
      ? ((
          await db.secret.findFirst({
            where: {
              deletedAt: null,
              id: serviceId,
              workspaceId: found.vaultId,
            },
            select: { currentVersion: true },
          })
        )?.currentVersion ?? 0)
      : 0;
  if (current !== expected) {
    throw new ServiceError(
      "CONFLICT",
      `The service changed since you read it (now version ${current}). Read it again.`,
    );
  }
};
