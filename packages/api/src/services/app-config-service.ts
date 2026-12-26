import { db, Prisma } from "@onecli/db";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { getCrypto } from "../providers";
import { scopedOwner } from "../lib/ciphertext-owners";
import { logger } from "../lib/logger";
import { ServiceError } from "./errors";
import { VAULT_POLICY_TX_OPTIONS } from "./permission-service";
import { withAuditTx, type AuditParams } from "./audit-service";
import type { OAuthConfigField } from "../apps/types";
import {
  configKeyFor,
  expandConfigKeys,
  isOAuthClientGroupId,
  providersForConfigKey,
} from "../apps/oauth/groups";
import type { TenantScope } from "./tenant-scope";
import {
  scopeWhere,
  scopeCreate,
  appConfigKey,
  isOrgScope,
} from "./tenant-scope";

/*
 * Every public function here takes `provider` as either an app id or a vendor
 * group id ("google"). Writes and the config's own reads go through
 * `configKeyFor`, so saving on Gmail stores (and reading on Drive finds) the
 * single `google` row. Credential *resolution* (which also honours legacy
 * per-app rows) lives in `resolveAppCredentials`, not here.
 */

/** Connection-provider filter for a config key (`in` all members for a group). */
const providerFilter = (key: string) => {
  const providers = providersForConfigKey(key);
  return providers.length === 1 ? providers[0]! : { in: providers };
};

/**
 * The key of the row that currently configures `provider` in this scope: the
 * vendor group row when present, else a legacy per-app row saved before
 * grouping (so the UI can still show, toggle, or remove it), else the group key.
 */
const existingKeyFor = async (
  scope: TenantScope,
  provider: string,
): Promise<string> => {
  const key = configKeyFor(provider);
  if (key === provider) return key;
  const groupRow = await db.appConfig.findUnique({
    where: appConfigKey(scope, key),
    select: { id: true },
  });
  if (groupRow) return key;
  const legacyRow = await db.appConfig.findUnique({
    where: appConfigKey(scope, provider),
    select: { id: true },
  });
  return legacyRow ? provider : key;
};

type Executor = Prisma.TransactionClient;

/** The audit row of a config change, from what it wrote. */
type AuditOf<T> = (result: T) => AuditParams;

/**
 * Runs a config change in one transaction, with its audit row when the
 * caller names one (`withAuditTx`): the change never commits without its
 * record. A sweep reaches every workspace of an organization, so it keeps
 * the vault policy transaction's limits.
 */
const inConfigTx = <T>(
  work: (tx: Executor) => Promise<T>,
  audit?: AuditOf<T>,
): Promise<T> =>
  audit
    ? withAuditTx(work, audit, VAULT_POLICY_TX_OPTIONS)
    : db.$transaction(work, VAULT_POLICY_TX_OPTIONS);

/**
 * The tenant fence of a raw `app_configs` query, as `scopeWhere`: the
 * vault's rows, the organization's own rows, or both. An absent side is
 * null, which matches no row.
 */
const fenceOf = (scope: TenantScope) => {
  if (!scope.workspaceId && !scope.organizationId) {
    throw new Error("TenantScope must have workspaceId or organizationId");
  }
  return {
    vaultId: scope.workspaceId ?? null,
    organizationId: scope.organizationId ?? null,
  };
};

/*
 * Config changes and sign-ins take the AppConfig row before any connection
 * row, so neither waits on the other in the reverse order. A save, toggle
 * or removal holds every row it changes or deletes `FOR UPDATE`, in id
 * order, before its disconnect sweep. A sign-in that stores a connection
 * minted with a row holds that row `FOR SHARE` and checks the settings it
 * signed in with are still the row's. So the connection lands either before
 * the sweep, which then removes it, or not at all.
 */

/** Locks the scope's rows of `providers` for a change. Answers their ids. */
const lockAppConfigsForChange = (
  tx: Executor,
  scope: TenantScope,
  providers: readonly string[],
) => {
  const { vaultId, organizationId } = fenceOf(scope);
  return tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM app_configs
     WHERE provider = ANY(${[...new Set(providers)]}::text[])
       AND (vault_id = ${vaultId}
            OR (organization_id = ${organizationId} AND scope = 'organization'))
     ORDER BY id
       FOR UPDATE`;
};

/** Holds one of the scope's rows for a sign-in. Answers it, or nothing. */
const holdAppConfigForSignIn = (
  tx: Executor,
  scope: TenantScope,
  id: string,
) => {
  const { vaultId, organizationId } = fenceOf(scope);
  return tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM app_configs
     WHERE id = ${id}
       AND (vault_id = ${vaultId}
            OR (organization_id = ${organizationId} AND scope = 'organization'))
       FOR SHARE`;
};

/** Equal in time that does not depend on where the values differ. */
const sameSecret = (a: string, b: string) =>
  timingSafeEqual(
    createHash("sha256").update(a).digest(),
    createHash("sha256").update(b).digest(),
  );

const disconnectIfConnected = async (
  scope: TenantScope,
  key: string,
  // When the caller already loaded the config row (delete/toggle fetch it for
  // their existence check), pass its id to skip re-resolving it for the sweep.
  knownConfigId?: string,
  // True when this change turns an org vendor client ON (save, toggle-on).
  enabling = false,
  executor: Executor = db,
) => {
  // Org-scope removal also drops the workspace connections this config minted:
  // their OAuth refresh tokens are bound to the client credentials being
  // removed, so refresh would fail against a different client. The provenance
  // FK finds exactly those — across every workspace, and nothing this config
  // didn't mint. OSS never has org rows, so this arm is inert there.
  const orgConfigId = isOrgScope(scope)
    ? (knownConfigId ??
      (
        await executor.appConfig.findUnique({
          where: appConfigKey(scope, key),
          select: { id: true },
        })
      )?.id)
    : undefined;

  // A group key covers every member app: their connections were minted with
  // the shared client being replaced or removed.
  await executor.appConnection.deleteMany({
    where: { ...scopeWhere(scope), provider: providerFilter(key) },
  });
  if (orgConfigId) {
    await executor.appConnection.deleteMany({
      where: { appConfigId: orgConfigId, scope: "workspace" },
    });
  }
  if (enabling) {
    const ids = await platformMintedConnectionIds(scope, key, executor);
    if (ids.length > 0) {
      await executor.appConnection.deleteMany({ where: { id: { in: ids } } });
    }
  }
};

/**
 * Workspace connections an org vendor client is about to take over: minted by
 * the platform's client (no provenance link), for a member app, in a workspace
 * of this org where that app resolves no client of its own (no usable
 * workspace vendor row or legacy per-app row: enabled AND carrying a secret,
 * the same rule credential resolution applies). Once the org row exists the
 * gateway refreshes them with the org's client, which did not mint their
 * refresh tokens, so refresh would fail. Dropping them turns that into a
 * visible "reconnect". Only for vendor group keys at org scope.
 */
const platformMintedConnectionIds = async (
  scope: TenantScope,
  key: string,
  executor: Executor,
): Promise<string[]> => {
  if (!isOrgScope(scope) || !isOAuthClientGroupId(key)) return [];
  const members = providersForConfigKey(key);
  const candidates = await executor.appConnection.findMany({
    where: {
      deletedAt: null,
      scope: "workspace",
      appConfigId: null,
      provider: { in: members },
      workspace: { organizationId: scope.organizationId! },
    },
    select: { id: true, provider: true, workspaceId: true },
  });
  if (candidates.length === 0) return [];
  const overrides = await executor.appConfig.findMany({
    where: {
      workspaceId: { in: [...new Set(candidates.map((c) => c.workspaceId!))] },
      enabled: true,
      credentials: { not: null },
      provider: { in: [key, ...members] },
    },
    select: { workspaceId: true, provider: true },
  });
  const own = new Set(overrides.map((o) => `${o.workspaceId}:${o.provider}`));
  return candidates
    .filter(
      (c) =>
        !own.has(`${c.workspaceId}:${key}`) &&
        !own.has(`${c.workspaceId}:${c.provider}`),
    )
    .map((c) => c.id);
};

export const getAppConfig = async (scope: TenantScope, provider: string) => {
  const key = await existingKeyFor(scope, provider);
  const config = await db.appConfig.findUnique({
    where: appConfigKey(scope, key),
    select: { settings: true, credentials: true, enabled: true },
  });

  if (!config) return null;

  return {
    settings: (config.settings as Record<string, string>) ?? {},
    hasCredentials: !!config.credentials,
    enabled: config.enabled,
  };
};

export interface AppConfigCredentials {
  /** Id of the AppConfig row these credentials came from (provenance link). */
  appConfigId: string;
  fields: Record<string, string>;
}

export const getAppConfigCredentials = async (
  scope: TenantScope,
  provider: string,
): Promise<AppConfigCredentials | null> => {
  const config = await db.appConfig.findUnique({
    where: appConfigKey(scope, provider),
    select: { id: true, settings: true, credentials: true, enabled: true },
  });

  if (!config || !config.enabled) return null;

  const settings = (config.settings as Record<string, string>) ?? {};

  if (!config.credentials) {
    return { appConfigId: config.id, fields: settings };
  }

  let decrypted: Record<string, string>;
  try {
    decrypted = JSON.parse(
      await getCrypto().decrypt(
        config.credentials,
        await scopedOwner("appConfig", scope, config.id),
      ),
    ) as Record<string, string>;
  } catch (err) {
    logger.warn(
      { err, ...scope, provider },
      "failed to decrypt app config credentials",
    );
    return { appConfigId: config.id, fields: settings };
  }

  return { appConfigId: config.id, fields: { ...settings, ...decrypted } };
};

/**
 * Decrypted credential fields for a specific AppConfig row by id — used by the
 * provenance-link refresh paths, where a connection must refresh with the
 * config that minted it (its refresh token is bound to that OAuth client).
 * Returns null when the row is missing or disabled, mirroring the gateway's
 * `find_app_config_by_connection` (`enabled = true`).
 */
export const getAppConfigCredentialsById = async (
  appConfigId: string,
  executor: Executor = db,
  // The tenant the row must belong to (`scopeWhere`), when the caller has one.
  scope?: TenantScope,
): Promise<Record<string, string> | null> => {
  const config = await executor.appConfig.findUnique({
    where: { id: appConfigId, ...(scope && scopeWhere(scope)) },
    select: {
      settings: true,
      credentials: true,
      enabled: true,
      organizationId: true,
      workspaceId: true,
    },
  });

  if (!config || !config.enabled) return null;

  const settings = (config.settings as Record<string, string>) ?? {};

  if (!config.credentials) return settings;

  try {
    const decrypted = JSON.parse(
      await getCrypto().decrypt(
        config.credentials,
        await scopedOwner("appConfig", config, appConfigId, executor),
      ),
    ) as Record<string, string>;
    return { ...settings, ...decrypted };
  } catch (err) {
    logger.warn(
      { err, appConfigId },
      "failed to decrypt app config credentials",
    );
    return settings;
  }
};

/**
 * The blast radius of removing or replacing an org-scoped app config: the
 * connections that would be disconnected. `orgConnections` are the config's own
 * org-scoped connections; `workspaceConnections` are the workspace connections it
 * minted (the provenance FK), across every workspace. Surfaced in the org admin's
 * confirm dialog — org scope only (a workspace config has no cross-workspace
 * fan-out).
 */
export const countAppConfigDependents = async (
  scope: TenantScope,
  provider: string,
): Promise<{ orgConnections: number; workspaceConnections: number }> => {
  const key = await existingKeyFor(scope, provider);
  const [orgConnections, row] = await Promise.all([
    db.appConnection.count({
      where: {
        deletedAt: null,
        ...scopeWhere(scope),
        provider: providerFilter(key),
      },
    }),
    db.appConfig.findUnique({
      where: appConfigKey(scope, key),
      select: { id: true },
    }),
  ]);

  const [linked, platformMinted] = await Promise.all([
    row
      ? db.appConnection.count({
          where: { deletedAt: null, appConfigId: row.id, scope: "workspace" },
        })
      : 0,
    // Platform-minted accounts a save/enable of this org vendor client would
    // make reconnect (empty once a first save has already swept them).
    platformMintedConnectionIds(scope, key, db).then((ids) => ids.length),
  ]);
  const workspaceConnections = linked + platformMinted;

  return { orgConnections, workspaceConnections };
};

export const upsertAppConfig = async (
  scope: TenantScope,
  provider: string,
  values: Record<string, string>,
  fieldDefinitions: OAuthConfigField[],
  audit?: AuditOf<{ id: string; provider: string }>,
) => {
  const key = configKeyFor(provider);
  const secretFields: Record<string, string> = {};
  const plainFields: Record<string, string> = {};

  for (const field of fieldDefinitions) {
    const value = values[field.name];
    if (field.secret) {
      if (value) secretFields[field.name] = value;
    } else {
      if (value) plainFields[field.name] = value;
    }
  }

  // The row this save lands on: the existing one, or a new id made here so
  // the value is sealed for its own row (one write).
  const target = await db.appConfig.findUnique({
    where: appConfigKey(scope, key),
    select: { id: true },
  });
  const rowId = target?.id ?? randomUUID();
  const owner = await scopedOwner("appConfig", scope, rowId);

  let encryptedCredentials: string | undefined;
  if (Object.keys(secretFields).length > 0) {
    encryptedCredentials = await getCrypto().encrypt(
      JSON.stringify(secretFields),
      owner,
    );
  } else {
    // An empty secret means "keep current": the secret of the row the form
    // showed, which for a grouped app may still be its pre-grouping per-app
    // row. That row is replaced by the group row below, so its secret must
    // carry over or the saved client would have none. A value from another
    // row is opened for that row and sealed again for this one, never copied.
    const existing = await db.appConfig.findUnique({
      where: appConfigKey(scope, await existingKeyFor(scope, provider)),
      select: { id: true, credentials: true },
    });
    if (existing?.credentials) {
      encryptedCredentials =
        existing.id === rowId
          ? existing.credentials
          : await getCrypto().encrypt(
              await getCrypto().decrypt(
                existing.credentials,
                await scopedOwner("appConfig", scope, existing.id),
              ),
              owner,
            );
    }
  }

  return inConfigTx(async (tx) => {
    // The row saved, and for a vendor group the pre-grouping per-app rows
    // it replaces, all before the sweep deletes a connection.
    const legacyKeys = isOAuthClientGroupId(key)
      ? providersForConfigKey(key)
      : [];
    await lockAppConfigsForChange(tx, scope, [key, ...legacyKeys]);
    await disconnectIfConnected(scope, key, undefined, true, tx);
    if (legacyKeys.length > 0) await removeLegacyMemberRows(scope, key, tx);

    return tx.appConfig.upsert({
      where: appConfigKey(scope, key),
      create: {
        id: rowId,
        ...scopeCreate(scope),
        provider: key,
        enabled: true,
        settings: plainFields as Prisma.InputJsonValue,
        credentials: encryptedCredentials ?? null,
      },
      update: {
        enabled: true,
        settings: plainFields as Prisma.InputJsonValue,
        ...(encryptedCredentials !== undefined && {
          credentials: encryptedCredentials,
        }),
      },
      select: { id: true, provider: true },
    });
  }, audit);
};

/**
 * Saving a vendor (group) config supersedes any pre-grouping per-app rows for
 * its members in the same scope: otherwise a stale per-app row would keep
 * winning resolution (app-first) for that one app. Their connections were
 * already swept by `disconnectIfConnected`. The caller holds them
 * (`lockAppConfigsForChange`).
 */
const removeLegacyMemberRows = async (
  scope: TenantScope,
  key: string,
  tx: Executor,
) => {
  const where = {
    ...scopeWhere(scope),
    provider: { in: providersForConfigKey(key) },
  };
  // Org rows also minted workspace connections (provenance FK). Drop those
  // BEFORE the rows go: onDelete SetNull would orphan them, and their refresh
  // tokens are bound to the legacy client being removed.
  if (isOrgScope(scope)) {
    const legacy = await tx.appConfig.findMany({ where, select: { id: true } });
    if (legacy.length === 0) return;
    await tx.appConnection.deleteMany({
      where: {
        appConfigId: { in: legacy.map((r) => r.id) },
        scope: "workspace",
      },
    });
  }
  await tx.appConfig.deleteMany({ where });
};

export const saveAppConfigWithoutDisconnect = async (
  scope: TenantScope,
  provider: string,
  clientId: string,
  clientSecret: string,
) => {
  const key = configKeyFor(provider);
  const target = await db.appConfig.findUnique({
    where: appConfigKey(scope, key),
    select: { id: true },
  });
  const rowId = target?.id ?? randomUUID();
  const encryptedCredentials = await getCrypto().encrypt(
    JSON.stringify({ clientSecret }),
    await scopedOwner("appConfig", scope, rowId),
  );

  return db.appConfig.upsert({
    where: appConfigKey(scope, key),
    create: {
      id: rowId,
      ...scopeCreate(scope),
      provider: key,
      enabled: true,
      settings: { clientId } as Prisma.InputJsonValue,
      credentials: encryptedCredentials,
    },
    update: {
      enabled: true,
      settings: { clientId } as Prisma.InputJsonValue,
      credentials: encryptedCredentials,
    },
    select: { id: true, provider: true },
  });
};

export const deleteAppConfig = async (
  scope: TenantScope,
  provider: string,
  audit?: AuditOf<{ id: string }>,
) => {
  const key = await existingKeyFor(scope, provider);
  return inConfigTx(async (tx) => {
    const [config] = await lockAppConfigsForChange(tx, scope, [key]);
    if (!config) {
      throw new ServiceError("NOT_FOUND", "App config not found");
    }
    // Disconnect BEFORE deleting the row: onDelete SetNull would null the
    // provenance FKs first and blind the org-scope dependent sweep.
    await disconnectIfConnected(scope, key, config.id, false, tx);
    return tx.appConfig.delete({
      where: appConfigKey(scope, key),
      select: { id: true },
    });
  }, audit);
};

export const hasAppConfig = async (
  scope: TenantScope,
  provider: string,
): Promise<boolean> => {
  const config = await db.appConfig.findUnique({
    where: appConfigKey(scope, await existingKeyFor(scope, provider)),
    select: { enabled: true, credentials: true },
  });
  // "Configured" means usable: an enabled row must also carry credentials, or
  // the resolver rejects it at connect time (the app grid/detail apply the same
  // gate), which would otherwise let a half-saved config reach a failing OAuth.
  return !!config?.enabled && !!config.credentials;
};

export const listConfiguredProviders = async (
  scope: TenantScope,
): Promise<string[]> => {
  const configs = await db.appConfig.findMany({
    where: { ...scopeWhere(scope), enabled: true },
    select: { provider: true },
  });
  // A group row configures every member app.
  return expandConfigKeys(configs.map((c) => c.provider));
};

export interface AppConfigState {
  enabled: boolean;
  hasCredentials: boolean;
}

/**
 * What one organization saved, for each of the named apps, in one read. An
 * app's row is found as `existingKeyFor` finds it: its vendor group row when
 * there is one, else a row saved under the app's own id, else nothing. Only
 * whether a secret is stored leaves this function, never the stored text.
 */
export const listOrgAppConfigStates = async (
  organizationId: string,
  providers: string[],
): Promise<Map<string, AppConfigState>> => {
  const rows = await db.appConfig.findMany({
    where: { organizationId, scope: "organization" },
    select: { provider: true, enabled: true, credentials: true },
  });
  const byKey = new Map<string, AppConfigState>(
    rows.map((row) => [
      row.provider,
      { enabled: row.enabled, hasCredentials: !!row.credentials },
    ]),
  );
  const states = new Map<string, AppConfigState>();
  for (const provider of providers) {
    const state = byKey.get(configKeyFor(provider)) ?? byKey.get(provider);
    if (state) states.set(provider, state);
  }
  return states;
};

export const toggleAppConfigEnabled = async (
  scope: TenantScope,
  provider: string,
  enabled: boolean,
  audit?: AuditOf<{ id: string; enabled: boolean }>,
) => {
  const key = await existingKeyFor(scope, provider);
  return inConfigTx(async (tx) => {
    const [config] = await lockAppConfigsForChange(tx, scope, [key]);
    if (!config) {
      throw new ServiceError("NOT_FOUND", "App config not found");
    }
    await disconnectIfConnected(scope, key, config.id, enabled, tx);
    return tx.appConfig.update({
      where: appConfigKey(scope, key),
      data: { enabled },
      select: { id: true, enabled: true },
    });
  }, audit);
};

/**
 * Runs `write`, which stores a connection minted with AppConfig
 * `appConfigId`, only if the row, one of `scope`'s, still holds the
 * settings the sign-in used. The row is held `FOR SHARE` until `write`
 * commits (`holdAppConfigForSignIn`), so a save, toggle or removal either
 * sweeps the new connection or happened first and the sign-in is refused:
 * a connection never carries a token URL, API hosts or client its config
 * no longer has. Secret fields are compared in constant time.
 */
export const withUnchangedAppConfig = <T>(
  scope: TenantScope,
  appConfigId: string,
  signedInWith: Record<string, string>,
  fields: readonly Pick<OAuthConfigField, "name" | "secret">[],
  write: (tx: Executor) => Promise<T>,
): Promise<T> =>
  db.$transaction(async (tx) => {
    const [held] = await holdAppConfigForSignIn(tx, scope, appConfigId);
    const current =
      held && (await getAppConfigCredentialsById(appConfigId, tx, scope));
    const unchanged = (field: Pick<OAuthConfigField, "name" | "secret">) => {
      const now = current?.[field.name] ?? "";
      const then = signedInWith[field.name] ?? "";
      return field.secret ? sameSecret(now, then) : now === then;
    };
    // Every field is compared: no early exit on the first that differs.
    const changed = fields.filter((field) => !unchanged(field)).length > 0;
    if (!current || changed) {
      throw new ServiceError(
        "CONFLICT",
        "The app's settings changed during sign-in. Try again.",
      );
    }
    return write(tx);
  }, VAULT_POLICY_TX_OPTIONS);
