import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { getApp } from "../apps/registry";
import { isLlmProviderId } from "../llm/registry";
import { getServiceLinkHooks } from "../providers/hooks/service-link-hooks";
import type {
  LinkedServices,
  ServiceLinkClient,
} from "../providers/hooks/service-link-hooks";
import { ServiceError } from "./errors";
import {
  SOURCE_NOT_LISTABLE,
  sessionsCanListSource,
  sourceProviderName,
} from "./source-providers";
import {
  USABLE_SHARED_CONNECTION,
  USABLE_SHARED_SECRET,
} from "./shared-service-usable";

/**
 * What an agent session may use: rows of `agent_session_access`, each
 * naming a key (`secretId`), an app (`appConnectionId`) or a paired
 * password manager (`externalSourceId`) of the session's vault.
 *
 * One fence decides what "of the vault" means, for the write and for every
 * read: the vault's own live services, and the organization's services the
 * build says are shared with it. A row whose service was deleted stays in
 * the table and is read as not there, so a service restored within its 30
 * days is back in the sessions that listed it. A shared service taken away
 * from a vault is different: the sharing code deletes that vault's
 * sessions' rows for it, so sharing it again gives it back to no session.
 *
 * Zero credentials: the selects here load ids, names and types only.
 */

export type SessionServiceKind = "app" | "api_key" | "llm_key" | "source";

/** One thing a session may use, as its answers show it. */
export interface SessionServiceView {
  id: string;
  kind: SessionServiceKind;
  name: string;
  /** The app or LLM provider, a source's provider, or null for a plain key. */
  app: string | null;
  /**
   * True: the organization's service, shared with the vault. It is not
   * the vault's own, so the vault has no page for it.
   */
  shared: boolean;
}

/** The scope of a service that belongs to the organization, not a vault. */
const SHARED_SCOPE = "organization";

/** What a session is given, by table. Ids already checked against the vault. */
export interface SessionServices {
  secretIds: string[];
  connectionIds: string[];
  sourceIds: string[];
}

interface VaultFence {
  secret: Prisma.SecretWhereInput;
  connection: Prisma.AppConnectionWhereInput;
}

/**
 * The services a vault has now: its own, not deleted, and the shared ones
 * linked to it, as the gateway loads them (on, not deleted, and for an app
 * connected). Every arm names the organization.
 */
const fenceOf = (
  organizationId: string,
  vaultId: string,
  linked: LinkedServices,
): VaultFence => {
  const { secretIds, connectionIds } = linked;
  const own = {
    workspaceId: vaultId,
    scope: "workspace",
    workspace: { organizationId },
    deletedAt: null,
  };
  const shared = (ids: string[]) => ({
    id: { in: ids },
    scope: "organization",
    organizationId,
    workspaceId: null,
    ...USABLE_SHARED_SECRET,
  });
  return {
    secret: secretIds.length > 0 ? { OR: [own, shared(secretIds)] } : own,
    connection:
      connectionIds.length > 0
        ? {
            OR: [
              own,
              { ...shared(connectionIds), ...USABLE_SHARED_CONNECTION },
            ],
          }
        : own,
  };
};

const vaultFence = async (
  client: ServiceLinkClient,
  organizationId: string,
  vaultId: string,
): Promise<VaultFence> => {
  const hooks = getServiceLinkHooks();
  const [secretIds, connectionIds] = await Promise.all([
    hooks.linkedServiceIds(client, {
      organizationId,
      vaultId,
      table: "secret",
    }),
    hooks.linkedServiceIds(client, {
      organizationId,
      vaultId,
      table: "connection",
    }),
  ]);
  return fenceOf(organizationId, vaultId, { secretIds, connectionIds });
};

/** Vaults whose access rows are read at once, for a page of sessions. */
const VAULTS_AT_ONCE = 5;

/**
 * The `where`s of the access rows of these sessions that are inside their
 * vault's fence, one for each vault. The link hook is asked once for all
 * the vaults.
 *
 * One read a vault, and never one for all: a fence looks at the service
 * behind a row, which is six joins, and a read over twenty vaults joined
 * a hundred and twenty tables. PostgreSQL took 50 ms to plan that, each
 * time, where one vault's read is planned in under one.
 */
const fencedAccessWheres = async (
  client: ServiceLinkClient,
  organizationId: string,
  sessions: readonly { id: string; vaultId: string }[],
): Promise<Prisma.AgentSessionAccessWhereInput[]> => {
  if (sessions.length === 0) return [];
  const byVault = new Map<string, string[]>();
  for (const session of sessions) {
    byVault.set(session.vaultId, [
      ...(byVault.get(session.vaultId) ?? []),
      session.id,
    ]);
  }
  const linked = await getServiceLinkHooks().linkedServiceIdsOfVaults(client, {
    organizationId,
    vaultIds: [...byVault.keys()],
  });
  return [...byVault].map(([vaultId, sessionIds]) => {
    const fence = fenceOf(
      organizationId,
      vaultId,
      linked.get(vaultId) ?? { secretIds: [], connectionIds: [] },
    );
    return {
      organizationId,
      sessionId: { in: sessionIds },
      OR: [
        { secret: fence.secret },
        { appConnection: fence.connection },
        {
          externalSource: {
            workspaceId: vaultId,
            workspace: { organizationId },
          },
        },
      ],
    };
  });
};

/** Runs `read` for each vault's `where`, a few vaults at a time. */
const readEachVault = async <T>(
  wheres: readonly Prisma.AgentSessionAccessWhereInput[],
  read: (where: Prisma.AgentSessionAccessWhereInput) => Promise<T[]>,
): Promise<T[]> => {
  const out: T[] = [];
  for (let at = 0; at < wheres.length; at += VAULTS_AT_ONCE) {
    const rows = await Promise.all(
      wheres.slice(at, at + VAULTS_AT_ONCE).map(read),
    );
    out.push(...rows.flat());
  }
  return out;
};

const serviceNotFound = () =>
  new ServiceError("NOT_FOUND", "No such service in this vault.");

const sourceNotFound = () =>
  new ServiceError("NOT_FOUND", "No such source in this vault.");

/**
 * The services a session is given. `"all"`: every service the vault has
 * now, and never a source. A list: each id must be a service the vault has
 * now, or the whole ask is `NOT_FOUND`, the same for an id of another vault
 * or another organization as for one that does not exist.
 */
export const resolveSessionServices = async (
  client: ServiceLinkClient,
  organizationId: string,
  vaultId: string,
  services: "all" | readonly string[],
): Promise<Pick<SessionServices, "secretIds" | "connectionIds">> => {
  const fence = await vaultFence(client, organizationId, vaultId);
  const ids = services === "all" ? null : [...new Set(services)];
  if (ids !== null && ids.length === 0) {
    return { secretIds: [], connectionIds: [] };
  }
  // Said again here, beside the fence: no deleted service is ever given.
  const only =
    ids === null ? { deletedAt: null } : { id: { in: ids }, deletedAt: null };
  const [secrets, connections] = await Promise.all([
    client.secret.findMany({
      where: { AND: [fence.secret, only] },
      select: { id: true },
    }),
    client.appConnection.findMany({
      where: { AND: [fence.connection, only] },
      select: { id: true },
    }),
  ]);
  if (ids !== null && secrets.length + connections.length !== ids.length) {
    throw serviceNotFound();
  }
  return {
    secretIds: secrets.map((row) => row.id),
    connectionIds: connections.map((row) => row.id),
  };
};

/**
 * The services of one app (or one model provider) the vault has
 * now: its keys of that type and its connections of that provider, read
 * through the vault's fence in one read of each table.
 */
export const vaultServicesOfApp = async (
  client: ServiceLinkClient,
  organizationId: string,
  vaultId: string,
  app: string,
): Promise<Pick<SessionServices, "secretIds" | "connectionIds">> => {
  const fence = await vaultFence(client, organizationId, vaultId);
  const [secrets, connections] = await Promise.all([
    client.secret.findMany({
      where: { AND: [fence.secret, { type: app, deletedAt: null }] },
      select: { id: true },
    }),
    client.appConnection.findMany({
      where: { AND: [fence.connection, { provider: app, deletedAt: null }] },
      select: { id: true },
    }),
  ]);
  return {
    secretIds: secrets.map((row) => row.id),
    connectionIds: connections.map((row) => row.id),
  };
};

/**
 * The vault's sources a session is given: each id must be one of them, and
 * one a session can list. A source that is read through keys only is
 * refused, `UNPROCESSABLE`: the row would do nothing.
 */
export const resolveSessionSources = async (
  client: ServiceLinkClient,
  organizationId: string,
  vaultId: string,
  sourceIds: readonly string[],
): Promise<string[]> => {
  const ids = [...new Set(sourceIds)];
  if (ids.length === 0) return [];
  const rows = await client.vaultConnection.findMany({
    where: {
      id: { in: ids },
      workspaceId: vaultId,
      workspace: { organizationId },
    },
    select: { id: true, provider: true },
  });
  if (rows.length !== ids.length) throw sourceNotFound();
  const unlistable = rows.find((row) => !sessionsCanListSource(row.provider));
  if (unlistable) {
    const message = `${sourceProviderName(unlistable.provider)} is used through keys that point at it, so an agent session cannot list it.`;
    throw new ServiceError("UNPROCESSABLE", message, [
      { field: "sources", issue: SOURCE_NOT_LISTABLE, message },
    ]);
  }
  return rows.map((row) => row.id);
};

/**
 * One id as the one row to give: a service the vault has now, else one of
 * its sources. `NOT_FOUND` for anything else.
 */
export const resolveSessionAddition = async (
  client: ServiceLinkClient,
  organizationId: string,
  vaultId: string,
  id: string,
): Promise<SessionServices> => {
  try {
    const found = await resolveSessionServices(
      client,
      organizationId,
      vaultId,
      [id],
    );
    return { ...found, sourceIds: [] };
  } catch (err) {
    if (!(err instanceof ServiceError) || err.code !== "NOT_FOUND") throw err;
  }
  try {
    const sourceIds = await resolveSessionSources(
      client,
      organizationId,
      vaultId,
      [id],
    );
    return { secretIds: [], connectionIds: [], sourceIds };
  } catch (err) {
    if (err instanceof ServiceError && err.code === "NOT_FOUND") {
      throw serviceNotFound();
    }
    throw err;
  }
};

/** Writes the rows of what a session is given. One already there is left as it is. */
export const addSessionAccessInTx = async (
  tx: Prisma.TransactionClient,
  session: { id: string; organizationId: string },
  services: SessionServices,
  addedByUserId: string | null,
): Promise<number> => {
  const base = {
    organizationId: session.organizationId,
    sessionId: session.id,
    addedByUserId,
  };
  const data = [
    ...services.secretIds.map((secretId) => ({ ...base, secretId })),
    ...services.connectionIds.map((appConnectionId) => ({
      ...base,
      appConnectionId,
    })),
    ...services.sourceIds.map((externalSourceId) => ({
      ...base,
      externalSourceId,
    })),
  ];
  if (data.length === 0) return 0;
  const { count } = await tx.agentSessionAccess.createMany({
    data,
    skipDuplicates: true,
  });
  return count;
};

/**
 * Takes one id out of a session, whichever table it is in. The row is
 * found by the session and the organization, never by the id alone.
 */
export const removeSessionAccessInTx = async (
  tx: Prisma.TransactionClient,
  session: { id: string; organizationId: string },
  id: string,
): Promise<number> => {
  const { count } = await tx.agentSessionAccess.deleteMany({
    where: {
      sessionId: session.id,
      organizationId: session.organizationId,
      OR: [{ secretId: id }, { appConnectionId: id }, { externalSourceId: id }],
    },
  });
  return count;
};

const accessSelect = {
  sessionId: true,
  createdAt: true,
  secret: { select: { id: true, name: true, type: true, scope: true } },
  appConnection: {
    select: { id: true, provider: true, label: true, scope: true },
  },
  externalSource: { select: { id: true, provider: true, name: true } },
} satisfies Prisma.AgentSessionAccessSelect;

type AccessRow = Prisma.AgentSessionAccessGetPayload<{
  select: typeof accessSelect;
}>;

const toView = (row: AccessRow): SessionServiceView | null => {
  if (row.secret) {
    const llm = isLlmProviderId(row.secret.type);
    return {
      id: row.secret.id,
      kind: llm ? "llm_key" : "api_key",
      name: row.secret.name,
      app: llm ? row.secret.type : null,
      shared: row.secret.scope === SHARED_SCOPE,
    };
  }
  if (row.appConnection) {
    const { id, provider, label, scope } = row.appConnection;
    return {
      id,
      kind: "app",
      name: label ?? getApp(provider)?.name ?? provider,
      app: provider,
      shared: scope === SHARED_SCOPE,
    };
  }
  if (row.externalSource) {
    const { id, provider, name } = row.externalSource;
    return {
      id,
      kind: "source",
      name: name ?? provider,
      app: provider,
      shared: false,
    };
  }
  return null;
};

/**
 * The vaults in which a session's row for this service counts, for the
 * list "sessions with this service". The same fence as a session's own
 * list, read from the service's side, in a number of reads that does not
 * grow with the vaults: the vault's own service or a source counts in its
 * own vault. A shared service that can be used counts in the vaults it is
 * linked to, asked of the link hook once, for the vaults that have a
 * session holding it. An id that names nothing here counts nowhere.
 */
export const vaultsWhereServiceCounts = async (
  organizationId: string,
  serviceId: string,
  client: ServiceLinkClient = db,
): Promise<string[]> => {
  const own = {
    scope: "workspace",
    workspace: { organizationId },
  };
  const shared = { scope: "organization", organizationId, workspaceId: null };
  const select = { scope: true, workspaceId: true } as const;
  const [secret, connection, source] = await Promise.all([
    client.secret.findFirst({
      where: {
        id: serviceId,
        deletedAt: null,
        OR: [own, { ...shared, ...USABLE_SHARED_SECRET }],
      },
      select,
    }),
    client.appConnection.findFirst({
      where: {
        id: serviceId,
        deletedAt: null,
        OR: [own, { ...shared, ...USABLE_SHARED_CONNECTION }],
      },
      select,
    }),
    client.vaultConnection.findFirst({
      where: { id: serviceId, workspace: { organizationId } },
      select: { workspaceId: true },
    }),
  ]);
  if (source) return [source.workspaceId];
  const service = secret ?? connection;
  if (!service) return [];
  if (service.scope !== SHARED_SCOPE) {
    return service.workspaceId ? [service.workspaceId] : [];
  }
  const holders = await client.agentSession.findMany({
    where: {
      organizationId,
      access: {
        some: {
          organizationId,
          OR: [{ secretId: serviceId }, { appConnectionId: serviceId }],
        },
      },
    },
    distinct: ["vaultId"],
    select: { vaultId: true },
  });
  if (holders.length === 0) return [];
  const linked = await getServiceLinkHooks().linkedServiceIdsOfVaults(client, {
    organizationId,
    vaultIds: holders.map((holder) => holder.vaultId),
  });
  return [...linked]
    .filter(([, ids]) =>
      (secret ? ids.secretIds : ids.connectionIds).includes(serviceId),
    )
    .map(([vaultId]) => vaultId);
};

/**
 * What each of these sessions may use now, oldest first. Only rows
 * inside their vault's fence: a deleted service, one shared no more, or a
 * source that left the vault is not listed. A session with nothing has an
 * empty list. This loads a row for every service of every session, so it
 * is for one session's read: a list counts with `sessionServiceCountsOf`.
 */
export const sessionServicesOf = async (
  organizationId: string,
  sessions: readonly { id: string; vaultId: string }[],
  client: ServiceLinkClient = db,
): Promise<Map<string, SessionServiceView[]>> => {
  const out = new Map<string, SessionServiceView[]>(
    sessions.map((session) => [session.id, []]),
  );
  const wheres = await fencedAccessWheres(client, organizationId, sessions);
  const rows = await readEachVault(wheres, (where) =>
    client.agentSessionAccess.findMany({
      where,
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: accessSelect,
    }),
  );
  for (const row of rows) {
    const view = toView(row);
    if (view) out.get(row.sessionId)?.push(view);
  }
  return out;
};

/**
 * How many services each of these sessions may use now, under the same
 * fence as `sessionServicesOf`, counted by the database: no row of a
 * service is loaded. A session with nothing counts 0.
 */
export const sessionServiceCountsOf = async (
  organizationId: string,
  sessions: readonly { id: string; vaultId: string }[],
): Promise<Map<string, number>> => {
  const out = new Map<string, number>(
    sessions.map((session) => [session.id, 0]),
  );
  const wheres = await fencedAccessWheres(db, organizationId, sessions);
  const counts = await readEachVault(wheres, (where) =>
    db.agentSessionAccess.groupBy({
      by: ["sessionId"],
      where,
      _count: { _all: true },
    }),
  );
  for (const { sessionId, _count } of counts) out.set(sessionId, _count._all);
  return out;
};
