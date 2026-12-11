import { db, Prisma } from "@onecli/db";
import { createPrivateKey, randomUUID } from "node:crypto";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { getCrypto } from "../providers";
import { ciphertextOwner, scopedOwner } from "../lib/ciphertext-owners";
import {
  expireServiceRequestsInTx,
  type ClosedRequests,
} from "./access-request-expiry";
import { ServiceError } from "./errors";
import type { TenantScope } from "./tenant-scope";
import type { CiphertextOwner } from "../lib/crypto-types";
import { scopeWhere, scopeCreate, scopeOwnership } from "./tenant-scope";
import {
  BOUND_HOST_METADATA_KEY,
  deriveBoundHost,
  extractLabel,
  reconnectLabel,
} from "../lib/connection-display";
import { missingPermissions } from "../apps/missing-permissions";
import {
  appDefaultFor,
  withVaultPolicyTx,
  writeAppDefaultInTx,
  writeServicePermissionsInTx,
  type VaultAppDefault,
} from "./permission-service";

/**
 * The metadata to persist: the caller's, with `bound_host` set ONLY from the
 * credential field the gateway gates injection on (never taken from the
 * caller — a supplied key is dropped). The one write point for that key, so
 * every connect path (OAuth callback, API key, credentials import) records it
 * the same way, and no provider's own metadata can steer an agent elsewhere.
 */
const withBoundHost = (
  provider: string,
  credentials: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined => {
  const boundHost = deriveBoundHost(provider, credentials);
  if (!metadata && !boundHost) return undefined;
  const rest = Object.fromEntries(
    Object.entries(metadata ?? {}).filter(
      ([key]) => key !== BOUND_HOST_METADATA_KEY,
    ),
  );
  return boundHost ? { ...rest, [BOUND_HOST_METADATA_KEY]: boundHost } : rest;
};

const CONNECTION_SELECT = {
  id: true,
  provider: true,
  label: true,
  status: true,
  scopes: true,
  scope: true,
  metadata: true,
  connectedAt: true,
  // Set when the provider refused the refresh token: the dashboard flags the
  // account "Needs reconnect" (cleared by `reconnectConnection`).
  reauthRequiredAt: true,
  // Set on a connection that copies another connection (a shared GitHub App
  // installation): the dashboard names where it comes from.
  sourceConnectionId: true,
} as const satisfies Prisma.AppConnectionSelect;

/**
 * A listed connection plus the requested permissions its grant lacks (the
 * user unticked them on the consent screen). Derived on read from the stored
 * `scopes`, so it covers every existing row and clears itself on a reconnect
 * that grants them. Names and descriptions only: never a credential.
 */
const withMissingPermissions = <
  T extends { provider: string; scopes: string[] },
>(
  connection: T,
) => ({
  ...connection,
  missingPermissions: missingPermissions(
    connection.provider,
    connection.scopes,
  ),
});

export const listConnections = async (scope: TenantScope) => {
  const rows = await db.appConnection.findMany({
    where: { ...scopeWhere(scope), deletedAt: null },
    select: CONNECTION_SELECT,
    orderBy: { connectedAt: "desc" },
  });
  return rows.map(withMissingPermissions);
};

export const listConnectionsByProvider = async (
  scope: TenantScope,
  provider: string,
) => {
  const rows = await db.appConnection.findMany({
    where: { deletedAt: null, ...scopeWhere(scope), provider },
    select: CONNECTION_SELECT,
    orderBy: { connectedAt: "desc" },
  });
  return rows.map(withMissingPermissions);
};

/**
 * Where a GitHub App installation is already connected in an organization
 * (its org-level row, or a row in one of its workspaces), so a connect never
 * makes a second connection of it: one account, one connection.
 */
export const findInstallationConnection = async (
  organizationId: string,
  installationId: unknown,
  executor: Prisma.TransactionClient = db,
) => {
  if (typeof installationId !== "string" || !installationId) return null;
  return executor.appConnection.findFirst({
    where: {
      deletedAt: null,
      provider: "github-app",
      status: "connected",
      metadata: { path: ["installationId"], equals: installationId },
      OR: [
        { scope: "organization", organizationId },
        { scope: "workspace", workspace: { organizationId } },
      ],
    },
    orderBy: [{ scope: "asc" }, { connectedAt: "asc" }],
    select: { id: true, scope: true, workspaceId: true },
  });
};

/**
 * Stores a new connection. In a vault that has an access record it also
 * writes the app's default permission (everything allowed:
 * `appDefaultFor`) in the same transaction as the row, and
 * publishes the vault. An organization connection, and a vault with no
 * access record, get the row alone, as before. Add-only: a reconnect never
 * comes here, so permissions someone set are never rewritten.
 */
export const createConnection = async (
  scope: TenantScope,
  provider: string,
  credentials: Record<string, unknown>,
  options?: {
    scopes?: string[];
    metadata?: Record<string, unknown>;
    label?: string;
    /** AppConfig row that minted these credentials; null for env/no-config. */
    appConfigId?: string;
    /** Who connected it, recorded on the default's rules. */
    userId?: string | null;
    /**
     * The default, already settled by `appDefaultFor`. Required when
     * `executor` is the caller's own transaction, which `appDefaultFor`
     * does not read through; otherwise it is settled here.
     */
    appDefault?: VaultAppDefault | null;
  },
  executor: Prisma.TransactionClient = db,
) => {
  // The id is made here so the value is sealed for its own row (one insert).
  const id = randomUUID();
  const encryptedCredentials = await getCrypto().encrypt(
    JSON.stringify(credentials),
    await scopedOwner("appConnection", scope, id, executor),
  );

  const row = {
    data: {
      id,
      ...scopeCreate(scope),
      provider,
      status: "connected",
      label: options?.label || extractLabel(options?.metadata),
      credentials: encryptedCredentials,
      scopes: options?.scopes ?? [],
      metadata: withBoundHost(provider, credentials, options?.metadata) as
        | Prisma.InputJsonValue
        | undefined,
      appConfigId: options?.appConfigId ?? null,
    },
    select: { id: true, provider: true, status: true, label: true },
  };
  const vaultId = scope.workspaceId;
  if (!vaultId) return executor.appConnection.create(row);
  const userId = options?.userId ?? null;

  if (executor !== db) {
    // The caller's transaction: the default was settled before it began.
    if (options?.appDefault === undefined) {
      throw new Error(
        "createConnection in a caller's transaction needs options.appDefault, settled by appDefaultFor before the transaction",
      );
    }
    const created = await executor.appConnection.create(row);
    if (options.appDefault) {
      await writeAppDefaultInTx(
        executor,
        vaultId,
        created,
        options.appDefault,
        userId,
      );
    }
    return created;
  }

  const appDefault =
    options?.appDefault !== undefined
      ? options.appDefault
      : await appDefaultFor(vaultId, provider);
  if (!appDefault) return db.appConnection.create(row);
  return withVaultPolicyTx(vaultId, userId, async (tx) => {
    const created = await tx.appConnection.create(row);
    await writeServicePermissionsInTx(
      tx,
      appDefault.organizationId,
      vaultId,
      { table: "connection", id: created.id, provider: created.provider },
      appDefault.write,
      userId,
    );
    return created;
  });
};

export const reconnectConnection = async (
  scope: TenantScope,
  connectionId: string,
  credentials: Record<string, unknown>,
  options?: {
    scopes?: string[];
    metadata?: Record<string, unknown>;
    label?: string;
    /** AppConfig row that minted these credentials; null for env/no-config. */
    appConfigId?: string;
  },
  executor: Prisma.TransactionClient = db,
) => {
  const existing = await executor.appConnection.findFirst({
    where: { ...scopeOwnership(scope, connectionId), deletedAt: null },
    select: {
      id: true,
      label: true,
      provider: true,
      metadata: true,
      credentials: true,
      updatedAt: true,
      organizationId: true,
      workspaceId: true,
    },
  });

  if (!existing) {
    throw new ServiceError("NOT_FOUND", "Connection not found");
  }
  const owner = await scopedOwner(
    "appConnection",
    existing,
    existing.id,
    executor,
  );

  let reconnectMetadata = options?.metadata;
  let reconnectScopes = options?.scopes;
  if (existing.provider === "github-app") {
    const previous = await readGitHubCredentials(existing.credentials, owner);
    if (
      options?.metadata &&
      (previous.app_id !== credentials.app_id ||
        previous.installation_id !== credentials.installation_id)
    ) {
      throw new ServiceError(
        "CONFLICT",
        "Reconnect must use the same GitHub App installation",
      );
    }
    // Historical null means unrestricted, just like an absent pin.
    if (previous.repositories !== undefined && previous.repositories !== null) {
      const repositories = previous.repositories;
      if (
        !Array.isArray(repositories) ||
        repositories.length === 0 ||
        !repositories.every(
          (repo): repo is string => typeof repo === "string" && repo.length > 0,
        )
      ) {
        throw new ServiceError(
          "UNPROCESSABLE",
          "Invalid GitHub repository pin",
        );
      }
      const { app_id, installation_id, private_key } = credentials;
      if (
        typeof app_id !== "string" ||
        !app_id ||
        typeof installation_id !== "string" ||
        !installation_id ||
        typeof private_key !== "string" ||
        !private_key ||
        credentials.type !== "github_app"
      ) {
        throw new ServiceError("UNPROCESSABLE", "Invalid GitHub credentials");
      }
      const { mintGitHubInstallationToken } =
        await import("../apps/github-app");
      const minted = await mintGitHubInstallationToken({
        appId: app_id,
        privateKey: private_key,
        installationId: installation_id,
        repositories,
      });
      credentials = {
        ...credentials,
        repositories,
        access_token: minted.token,
        expires_at: minted.expiresAt,
      };
      reconnectScopes = Object.entries(minted.permissions).map(
        ([key, value]) => `${key}:${value}`,
      );
      reconnectMetadata = {
        ...(options?.metadata ??
          (existing.metadata &&
          typeof existing.metadata === "object" &&
          !Array.isArray(existing.metadata)
            ? existing.metadata
            : {})),
        repositorySelection: "selected",
        repos: repositories,
        tags: repositories.map((repo) => repo.split("/").pop() ?? repo),
        permissions: minted.permissions,
      };
    }
  }
  const encryptedCredentials = await getCrypto().encrypt(
    JSON.stringify(credentials),
    owner,
  );

  // Provenance is rewritten only when the caller expresses one: a re-mint
  // passes `appConfigId` (a value to link, or `undefined` to clear a stale
  // link); a bare token-persist omits the key entirely so the existing link is
  // preserved (Prisma treats an absent field as "leave unchanged").
  const provenanceUpdate =
    options && "appConfigId" in options
      ? { appConfigId: options.appConfigId ?? null }
      : {};

  // Metadata is replaced only when the caller sends it (a re-auth); a bare
  // token persist leaves it — and its recorded bound host — untouched.
  const metadata = reconnectMetadata
    ? withBoundHost(existing.provider, credentials, reconnectMetadata)
    : undefined;

  const updated = await executor.appConnection
    .update({
      where: {
        ...scopeOwnership(scope, existing.id),
        updatedAt: existing.updatedAt,
        credentials: existing.credentials,
      },
      data: {
        status: "connected",
        // New credentials supersede the ones the provider refused. Also right for
        // a bare token persist: it only happens after a successful refresh.
        reauthRequiredAt: null,
        // New credentials: the service was rotated now.
        rotatedAt: new Date(),
        // An explicit label wins; otherwise `reconnectLabel` keeps a user's
        // rename and lets a provider-derived name follow the account.
        label: options?.label || reconnectLabel(existing, options?.metadata),
        credentials: encryptedCredentials,
        scopes: reconnectScopes ?? undefined,
        metadata: metadata as Prisma.InputJsonValue | undefined,
        ...provenanceUpdate,
        // Re-auth gives a shared connection its own key, retaining its repo pin.
        ...(options?.metadata ? { sourceConnectionId: null } : {}),
      },
      select: { id: true, provider: true, status: true, label: true },
    })
    .catch((error: unknown) => {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2025"
      ) {
        throw new ServiceError(
          "CONFLICT",
          "This connection changed while reconnecting. Try again.",
        );
      }
      throw error;
    });
  // A re-auth can move the bound host (a different org); a bare token
  // persist carries no metadata and changes nothing the agent reads.
  return updated;
};

/**
 * Record which AppConfig minted a connection, after the fact — used by the
 * credentials-import path, where the workspace config row is saved only after the
 * connection is created. Scope-guarded so it can only touch the caller's own row.
 */
export const linkConnectionToAppConfig = async (
  scope: TenantScope,
  connectionId: string,
  appConfigId: string,
) => {
  await db.appConnection.updateMany({
    where: scopeOwnership(scope, connectionId),
    data: { appConfigId },
  });
};

export const updateConnectionLabel = async (
  scope: TenantScope,
  connectionId: string,
  input: { label?: string; allowPlainHttp?: boolean },
) => {
  const existing = await db.appConnection.findFirst({
    where: { ...scopeOwnership(scope, connectionId), deletedAt: null },
    select: { id: true },
  });

  if (!existing) {
    throw new ServiceError("NOT_FOUND", "Connection not found");
  }

  const updated = await db.appConnection.update({
    where: { id: existing.id },
    data: {
      ...(input.label !== undefined && { label: input.label }),
      // Whether this credential may go over plain http://.
      ...(input.allowPlainHttp !== undefined && {
        allowPlainHttp: input.allowPlainHttp,
      }),
    },
    select: {
      id: true,
      provider: true,
      status: true,
      label: true,
      allowPlainHttp: true,
    },
  });
  // The label is what the agent's connected-apps list names the account by.
  return updated;
};

/**
 * Moves a vault's connection up to the organization, in place: the same row
 * (same id and credentials) becomes the organization's.
 *
 * It moves the row and nothing else. An organization's service reaches a
 * vault only when the build says the vault has it, so the caller must, in
 * the same transaction, record that the vault it came from still has it
 * (`vaultServiceMovedUp` of the service link hooks) or undo the move.
 * Without that the vault's agent sessions lose the connection, and in a
 * build with no sharing no vault can use it again. The one caller is the
 * organization's GitHub callback (`connectGitHubInstallation`), which has
 * checked the admin role, audits and flushes the gateway. A legacy copy of
 * an installation is refused.
 */
export const promoteConnectionToOrganization = async (
  workspaceId: string,
  organizationId: string,
  connectionId: string,
  executor: Prisma.TransactionClient = db,
) => {
  const existing = await executor.appConnection.findFirst({
    where: {
      deletedAt: null,
      id: connectionId,
      workspaceId,
      scope: "workspace",
      workspace: { organizationId },
    },
    select: {
      id: true,
      sourceConnectionId: true,
      metadata: true,
      updatedAt: true,
      provider: true,
    },
  });
  if (!existing) {
    throw new ServiceError("NOT_FOUND", "Connection not found");
  }
  if (existing.sourceConnectionId) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "A shared connection can't be moved to the organization. Share the original installation instead.",
    );
  }
  // One GitHub account, one connection per org: an installation the org
  // level already has is not moved up a second time.
  const meta = existing.metadata;
  const installationId =
    meta && typeof meta === "object" && !Array.isArray(meta)
      ? meta.installationId
      : undefined;
  const atOrg =
    existing.provider === "github-app"
      ? await findInstallationConnection(
          organizationId,
          installationId,
          executor,
        )
      : null;
  if (atOrg && atOrg.scope === "organization" && atOrg.id !== existing.id) {
    throw new ServiceError(
      "CONFLICT",
      "This GitHub account is already connected for the whole organization.",
    );
  }

  const updated = await executor.appConnection.update({
    where: {
      id: existing.id,
      workspaceId,
      scope: "workspace",
      sourceConnectionId: null,
      updatedAt: existing.updatedAt,
      workspace: { organizationId },
    },
    data: { scope: "organization", organizationId, workspaceId: null },
    select: { id: true, provider: true, status: true, label: true },
  });
  return updated;
};

/**
 * Deletes a connection. With `outer`, it runs inside that transaction, at
 * that transaction's isolation level, and sends no flush: the caller sends
 * it after its own commit, for the organization this returns (set when
 * copies were detached).
 */
export const deleteConnection = async (
  scope: TenantScope,
  connectionId: string,
  outer: Prisma.TransactionClient | undefined,
  /** Told how many waiting access requests the delete closed. Required: a caller that forgot it would audit 0. */
  closed: ClosedRequests,
) => {
  let closedInside = 0;
  let gone:
    | Prisma.AppConnectionGetPayload<{
        include: { workspace: { select: { organizationId: true } } };
      }>
    | undefined;
  const run = async (tx: Prisma.TransactionClient) => {
    // Block new FK borrowers until the source is deleted, not dedupe locks.
    if (scope.organizationId) {
      await tx.$queryRaw`SELECT id FROM app_connections WHERE id = ${connectionId} AND scope = 'organization' AND organization_id = ${scope.organizationId} FOR UPDATE`;
    } else if (scope.workspaceId) {
      await tx.$queryRaw`SELECT id FROM app_connections WHERE id = ${connectionId} AND scope = 'workspace' AND vault_id = ${scope.workspaceId} FOR UPDATE`;
    }
    const connection = await tx.appConnection.findFirst({
      where: { ...scopeOwnership(scope, connectionId), deletedAt: null },
      include: { workspace: { select: { organizationId: true } } },
    });
    if (!connection)
      throw new ServiceError("NOT_FOUND", "Connection not found");
    const organizationId = await detachCopies(tx, connection);
    closedInside = await expireRequestsOf(tx, connection);
    gone = connection;
    if (connection.scope === "organization") {
      // An organization connection (a shared service, where the build has
      // them) has no restore, so it goes at once.
      await tx.appConnection.delete({ where: { id: connection.id } });
    } else {
      // Soft: the row leaves every read and stays restorable until the
      // daily job destroys it. Its copies were handed their own key
      // above, so none borrows from a deleted row.
      await tx.appConnection.update({
        where: { id: connection.id },
        data: { deletedAt: new Date() },
      });
    }
    return organizationId;
  };
  if (outer) {
    const affected = await run(outer);
    closed.count += closedInside;
    return affected;
  }
  const affectedOrg = await db.$transaction(run, {
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
  });
  // Once more, after the commit. This transaction sees the database as it
  // was when it began, so a request an agent's ask committed while the
  // delete waited for it is not among those closed above. The ask holds
  // the connection's row until it commits (`lockServiceRows`), so the
  // delete ends after it, and this statement finds its request.
  const closedAfter = gone
    ? await db.$transaction((tx) => expireRequestsOf(tx, gone!))
    : 0;
  closed.count += closedInside + closedAfter;
  if (affectedOrg) flushGatewayCache({ organizationId: affectedOrg });
  return affectedOrg;
};

/**
 * Closes the access requests that wait for a connection about to go. A
 * vault's connection: the requests of that vault. An organization's (a
 * shared service): those of every vault of the organization. Answers how
 * many it closed.
 */
const expireRequestsOf = async (
  tx: Prisma.TransactionClient,
  connection: Prisma.AppConnectionGetPayload<{
    include: { workspace: { select: { organizationId: true } } };
  }>,
): Promise<number> => {
  const service = { table: "connection", id: connection.id } as const;
  if (connection.scope === "organization") {
    if (!connection.organizationId) return 0;
    return expireServiceRequestsInTx(
      tx,
      { organizationId: connection.organizationId, vaultId: null },
      service,
    );
  }
  if (!connection.workspaceId || !connection.workspace) return 0;
  return expireServiceRequestsInTx(
    tx,
    {
      organizationId: connection.workspace.organizationId,
      vaultId: connection.workspaceId,
    },
    service,
  );
};

const readGitHubCredentials = async (
  encrypted: string | null,
  owner: CiphertextOwner,
): Promise<Record<string, unknown>> => {
  try {
    const parsed: unknown = encrypted
      ? JSON.parse(await getCrypto().decrypt(encrypted, owner))
      : null;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "type" in parsed &&
      parsed.type === "github_app"
    ) {
      return Object.fromEntries(Object.entries(parsed));
    }
  } catch {
    // Credential parser/decryption errors must never reach the caller.
  }
  throw new ServiceError(
    "UNPROCESSABLE",
    "Invalid GitHub connection credentials",
  );
};

const validSigningKey = async (key: string): Promise<boolean> => {
  try {
    const { normalizePem } = await import("../apps/github-app");
    return createPrivateKey(normalizePem(key)).asymmetricKeyType === "rsa";
  } catch {
    return false;
  }
};

/**
 * Hand the source's signing key to its legacy copies before deleting it.
 * Each copy retains its own repository pin and token, and the transaction
 * rolls back rather than unlinking a malformed or foreign-tenant copy.
 */
const detachCopies = async (
  tx: Prisma.TransactionClient,
  source: Prisma.AppConnectionGetPayload<{
    include: { workspace: { select: { organizationId: true } } };
  }>,
) => {
  const copies = await tx.appConnection.findMany({
    where: { deletedAt: null, sourceConnectionId: source.id },
    include: { workspace: { select: { organizationId: true } } },
    orderBy: { id: "asc" },
  });
  if (copies.length === 0) return;
  const refuse = () =>
    new ServiceError(
      "UNPROCESSABLE",
      "Cannot safely detach shared GitHub connections",
    );
  const organizationId =
    source.scope === "organization"
      ? source.organizationId
      : source.workspace?.organizationId;
  if (
    source.provider !== "github-app" ||
    source.sourceConnectionId ||
    !organizationId
  )
    throw refuse();
  const original = await readGitHubCredentials(
    source.credentials,
    ciphertextOwner("appConnection", organizationId, source.id),
  );
  if (
    typeof original.private_key !== "string" ||
    !original.private_key.trim() ||
    typeof original.app_id !== "string" ||
    !original.app_id ||
    typeof original.installation_id !== "string" ||
    !original.installation_id
  )
    throw refuse();
  if (!(await validSigningKey(original.private_key))) throw refuse();
  for (const copy of copies) {
    const copyOrg =
      copy.scope === "organization"
        ? copy.organizationId
        : copy.workspace?.organizationId;
    if (copy.provider !== source.provider || copyOrg !== organizationId)
      throw refuse();
    const copyOwner = ciphertextOwner("appConnection", organizationId, copy.id);
    const own = await readGitHubCredentials(copy.credentials, copyOwner);
    if (
      own.repositories !== undefined &&
      own.repositories !== null &&
      (!Array.isArray(own.repositories) ||
        own.repositories.length === 0 ||
        !own.repositories.every(
          (repo) => typeof repo === "string" && repo.trim().length > 0,
        ))
    )
      throw refuse();
    if (
      typeof own.private_key === "string" &&
      !(await validSigningKey(own.private_key))
    )
      throw refuse();
    if (
      own.app_id !== original.app_id ||
      own.installation_id !== original.installation_id ||
      ("private_key" in own &&
        (typeof own.private_key !== "string" || !own.private_key.trim()))
    )
      throw refuse();
    await tx.appConnection.update({
      where: {
        id: copy.id,
        sourceConnectionId: source.id,
        credentials: copy.credentials,
        updatedAt: copy.updatedAt,
      },
      data: {
        sourceConnectionId: null,
        credentials: await getCrypto().encrypt(
          JSON.stringify({
            ...own,
            private_key: original.private_key,
          }),
          copyOwner,
        ),
      },
    });
  }
  return organizationId;
};
