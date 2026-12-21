import { randomUUID } from "node:crypto";
import { db, Prisma } from "@onecli/db";
import { getCrypto } from "../providers";
import {
  ciphertextOwner,
  scopedOwner,
  type OwnerScope,
} from "../lib/ciphertext-owners";
import { ServiceError } from "./errors";
import { sourceMetadata, valueMetadata } from "./key-metadata";
import {
  keySourceOf,
  sourceColumns,
  type KeySourceView,
} from "./key-source-service";

/**
 * A key's versions: one row per value a person set (create, a new value, a
 * restore), the newest 10 kept. A token the gateway refreshes is not a
 * version: the refresh keeps the same grant, and versions of it would push
 * a person's own out within a day.
 *
 * Each version's value is sealed for its own row (`service_versions`), so it
 * never opens as the service's value, and the service's never opens as a
 * version. Reads here never return a value.
 */

/** How many versions a key keeps. */
export const VERSIONS_KEPT = 10;

/** The non-secret part of a key at one version. */
export interface VersionConfig {
  /** Where the value is read. Null: a pasted value, sealed in the version. */
  source: KeySourceView | null;
  hostPattern: string;
  pathPattern: string | null;
  injectionConfig: Prisma.JsonValue | null;
}

export interface VersionView {
  version: number;
  createdAt: Date;
  createdByUserId: string | null;
  current: boolean;
  hostPattern: string;
  pathPattern: string | null;
  valueSource: string;
}

const configOf = (value: Prisma.JsonValue): VersionConfig => {
  const o =
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? value
      : {};
  const text = (v: Prisma.JsonValue | undefined): string | null =>
    typeof v === "string" ? v : null;
  return {
    // A version written before `sourceRef` has its 1Password reference in
    // `opRef` only. Its `sourceLabel` is read as a key's metadata's.
    source: keySourceOf({
      valueSource: text(o.valueSource) ?? "inline",
      sourceRef: text(o.sourceRef),
      opRef: text(o.opRef),
      metadata: o,
    }),
    hostPattern: text(o.hostPattern) ?? "",
    pathPattern: text(o.pathPattern),
    injectionConfig: o.injectionConfig ?? null,
  };
};

/** The config of a key as it is written (a create's data, or the row
 *  after an update). */
export const versionConfigOf = (row: {
  valueSource?: string;
  sourceRef?: string | null;
  opRef?: string | null;
  metadata?: unknown;
  hostPattern: string;
  pathPattern?: string | null;
  injectionConfig?: unknown;
}): VersionConfig => ({
  source: keySourceOf({
    valueSource: row.valueSource ?? "inline",
    sourceRef: row.sourceRef ?? null,
    opRef: row.opRef ?? null,
    metadata: jsonOrNull(row.metadata),
  }),
  hostPattern: row.hostPattern,
  pathPattern: row.pathPattern ?? null,
  injectionConfig: jsonOrNull(row.injectionConfig),
});

/** A JSON value in its read shape, or null (Prisma's JsonNull included). */
const jsonOrNull = (v: unknown): Prisma.JsonValue | null => {
  if (v === undefined || v === null || v === Prisma.JsonNull) return null;
  const text = JSON.stringify(v);
  if (text === undefined) return null;
  const parsed: Prisma.JsonValue = JSON.parse(text);
  return parsed;
};

const toJson = (config: VersionConfig): Prisma.InputJsonObject => ({
  // `opRef` too: what an API server from before `sourceRef` reads.
  ...sourceColumns(config.source),
  sourceLabel: config.source?.label ?? null,
  hostPattern: config.hostPattern,
  pathPattern: config.pathPattern,
  injectionConfig: config.injectionConfig ?? null,
});

/**
 * Where a key must still be when its row is locked: the vault the caller
 * was checked against, or the organization for an org-level key. `null`
 * only for a key made in the same transaction, which nobody can have moved.
 */
export type KeyFence = { workspaceId: string } | { organizationId: string };

/**
 * The fence for a key's owner scope, read as `scopeOwnership` reads it:
 * the organization first, then the vault. A scope with neither is refused.
 */
export const keyFenceOf = (scope: OwnerScope): KeyFence => {
  if (scope.organizationId) return { organizationId: scope.organizationId };
  if (scope.workspaceId) return { workspaceId: scope.workspaceId };
  throw new Error("A key's owner needs a vault id or an organization id");
};

/**
 * Locks a key's row for the caller's transaction and reads its version.
 * The lock orders concurrent writes of one key. With a fence, the row is
 * locked only while the key is still in the vault or organization the
 * caller was checked against, in that scope: the checks run before the
 * transaction, so a key moved since then reads as not found (null) and
 * nothing is written where nobody checked.
 */
export const lockKeyInTx = async (
  tx: Prisma.TransactionClient,
  secretId: string,
  fence: KeyFence | null,
): Promise<number | null> => {
  const where =
    fence === null
      ? Prisma.empty
      : "workspaceId" in fence
        ? Prisma.sql`AND vault_id = ${fence.workspaceId} AND scope = 'workspace'`
        : Prisma.sql`AND organization_id = ${fence.organizationId} AND scope = 'organization'`;
  const [locked] = await tx.$queryRaw<{ current_version: number }[]>`
    SELECT current_version FROM secrets
     WHERE id = ${secretId} AND deleted_at IS NULL ${where} FOR UPDATE`;
  return locked?.current_version ?? null;
};

/**
 * Writes the key's next version in the caller's transaction: the value
 * (sealed for the new version row), its config, who set it. Moves the
 * key's `current_version` and drops versions past the newest 10. Returns
 * the new version number. `plaintext` null: a 1Password reference, whose
 * value is never stored. `service.fence`: see `lockKeyInTx`.
 */
export const writeVersionInTx = async (
  tx: Prisma.TransactionClient,
  service: { secretId: string; organizationId: string; fence: KeyFence | null },
  plaintext: string | null,
  config: VersionConfig,
  userId: string | null,
): Promise<number> => {
  const current = await lockKeyInTx(tx, service.secretId, service.fence);
  if (current === null)
    throw new ServiceError("NOT_FOUND", "Service not found.");
  const version = current + 1;
  const id = randomUUID();
  const encryptedValue =
    plaintext === null
      ? null
      : await getCrypto().encrypt(
          plaintext,
          ciphertextOwner("serviceVersion", service.organizationId, id),
        );
  await tx.serviceVersion.create({
    data: {
      id,
      organizationId: service.organizationId,
      secretId: service.secretId,
      version,
      encryptedValue,
      config: toJson(config),
      createdByUserId: userId,
    },
  });
  await tx.secret.update({
    where: { id: service.secretId },
    data: { currentVersion: version },
  });
  await tx.serviceVersion.deleteMany({
    where: {
      secretId: service.secretId,
      organizationId: service.organizationId,
      version: { lte: version - VERSIONS_KEPT },
    },
  });
  return version;
};

/** A key's versions, newest first, fenced by its organization. No values. */
export const listVersions = async (
  organizationId: string,
  secretId: string,
): Promise<VersionView[]> => {
  const [secret, rows] = await Promise.all([
    db.secret.findFirst({
      where: {
        deletedAt: null,
        id: secretId,
        OR: [{ organizationId }, { workspace: { organizationId } }],
      },
      select: { currentVersion: true },
    }),
    db.serviceVersion.findMany({
      where: { secretId, organizationId },
      orderBy: { version: "desc" },
      select: {
        version: true,
        createdAt: true,
        createdByUserId: true,
        config: true,
      },
    }),
  ]);
  if (!secret) throw new ServiceError("NOT_FOUND", "Service not found.");
  return rows.map((r) => {
    const config = configOf(r.config);
    return {
      version: r.version,
      createdAt: r.createdAt,
      createdByUserId: r.createdByUserId,
      current: r.version === secret.currentVersion,
      hostPattern: config.hostPattern,
      pathPattern: config.pathPattern,
      valueSource: config.source?.provider ?? "inline",
    };
  });
};

/**
 * Where version `n` of a key reads its value, fenced by its organization.
 * Null: a pasted value, or no such version. A version never changes once
 * written, so the answer still holds for a restore that runs after it.
 */
export const versionSourceOf = async (
  organizationId: string,
  secretId: string,
  n: number,
): Promise<KeySourceView | null> => {
  const row = await db.serviceVersion.findFirst({
    where: { secretId, organizationId, version: n },
    select: { config: true },
  });
  return row ? configOf(row.config).source : null;
};

/**
 * Puts version `n` back as the key's value, as a new version, in the
 * caller's transaction. The value is opened for its version row and sealed
 * again for the key's own row, or the key points at the version's source
 * again (the caller checks it may first: `versionSourceOf`). Its metadata
 * is written again for what comes back. Returns the new version and when
 * the restored one was made (the dashboard warns when it is older than
 * the last rotation).
 *
 * The key is locked first, fenced by `service.scope` (the vault the caller
 * was checked against): a key moved out of it since answers 404, before
 * anything is read or written.
 */
export const restoreVersionInTx = async (
  tx: Prisma.TransactionClient,
  service: {
    secretId: string;
    organizationId: string;
    scope: OwnerScope;
    /** The key's type, which its metadata is written for. */
    type: string;
  },
  n: number,
  userId: string,
): Promise<{ version: number; restoredCreatedAt: Date }> => {
  const fence = keyFenceOf(service.scope);
  if ((await lockKeyInTx(tx, service.secretId, fence)) === null) {
    throw new ServiceError("NOT_FOUND", "Service not found.");
  }
  const row = await tx.serviceVersion.findFirst({
    where: {
      secretId: service.secretId,
      organizationId: service.organizationId,
      version: n,
    },
    select: { id: true, encryptedValue: true, config: true, createdAt: true },
  });
  if (!row) throw new ServiceError("NOT_FOUND", "Version not found.");
  const config = configOf(row.config);
  const plaintext =
    row.encryptedValue === null
      ? null
      : await getCrypto().decrypt(
          row.encryptedValue,
          ciphertextOwner("serviceVersion", service.organizationId, row.id),
        );
  const serviceOwner = await scopedOwner(
    "secret",
    service.scope,
    service.secretId,
    tx,
  );
  await tx.secret.update({
    where: { id: service.secretId },
    data: {
      ...sourceColumns(config.source),
      encryptedValue:
        plaintext === null
          ? null
          : await getCrypto().encrypt(plaintext, serviceOwner),
      metadata: config.source
        ? sourceMetadata(service.type, config.source.label)
        : valueMetadata(service.type, plaintext ?? ""),
      hostPattern: config.hostPattern,
      pathPattern: config.pathPattern,
      injectionConfig:
        config.injectionConfig === null
          ? Prisma.JsonNull
          : config.injectionConfig,
      // A sign-in's refresh token goes with the newest value only: the
      // refresh job must never write over the value put back here.
      refreshCiphertext: null,
      rotatedAt: new Date(),
    },
  });
  const version = await writeVersionInTx(
    tx,
    { ...service, fence },
    plaintext,
    config,
    userId,
  );
  return { version, restoredCreatedAt: row.createdAt };
};
