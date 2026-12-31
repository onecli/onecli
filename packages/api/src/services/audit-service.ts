import { randomUUID } from "node:crypto";
import { db, Prisma } from "@onecli/db";
import { logger } from "../lib/logger";
import { ServiceError } from "./errors";
import { flushGatewayCache } from "../lib/gateway-invalidate";

// ─── Constants ────────────────────────────────────────────────────────────────

export const AUDIT_ACTIONS = {
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  REGENERATE: "regenerate",
  DISCONNECT: "disconnect",
  // Policy engine: snapshot the draft policy set into the published set.
  PUBLISH: "publish",
  // A claimed resource passed its ownership proof (e.g. an org domain's
  // DNS TXT check).
  VERIFY: "verify",
  // Offering someone a place in the organization, and their taking it.
  // Distinct from CREATE/UPDATE because the offer and the membership it
  // leads to are audited separately, and reading the two in order is how
  // a join is reconstructed.
  INVITE: "invite",
  ACCEPT: "accept",
  // A denied or failed request (status `failure`) that only tried to read.
  READ: "read",
  // A service's value was replaced: a person set a new one, or the gateway
  // refreshed a token (actor kind `system`, system actor `gateway`).
  ROTATE: "rotate",
  // A service went from one vault to another (metadata: fromVaultId, vaultId).
  MOVE: "move",
  // An earlier version of a key was put back as its value (metadata:
  // serviceId, fromVersion, version).
  RESTORE: "restore",
  // A service removed for good with its versions, by a person or by the
  // daily retention job (system actor `retention`). Metadata keeps the
  // service's id and name, so the history still names what went.
  DESTROY: "destroy",
} as const;

export const AUDIT_RESOURCES = {
  // An agent session: started, changed, ended, a service added or removed.
  // Ids and names only: never its token.
  AGENT_SESSION: "agent-session",
  SECRET: "secret",
  // A secret manager connected to a vault: connected, replaced,
  // disconnected. Ids and the provider only: never its token or pairing code.
  SOURCE: "source",
  // The priority-ordered rule model (policy_rules). Old rows with the
  // retired `rule` resource still render: the log table maps the raw string.
  POLICY: "policy",
  API_KEY: "api-key",
  // A machine identity: made, renamed, paused, turned on, deleted. Ids and
  // names.
  IDENTITY: "identity",
  // A machine identity's auth key: made, revoked. Ids and names: never the
  // key.
  AUTH_KEY: "auth-key",
  // A person's device (`onecli login`): signed in, renamed, signed out.
  // Ids and names.
  DEVICE: "device",
  // A device's key: made at sign-in, replaced, revoked at sign-out. Ids
  // and names: never the key.
  DEVICE_KEY: "device-key",
  // An agent's sign-up: made (a system row in its unclaimed organization),
  // claimed by a person (in theirs), its asked services cleared from a
  // vault. Ids and names only: never its key, its link or its code.
  SIGNUP: "signup",
  APP_CONNECTION: "app-connection",
  APP_CONFIG: "app-config",
  WORKSPACE: "workspace",
  ORGANIZATION: "organization",
  // Auth-identity relink decisions.
  AUTH: "auth",
  // A `/v1` or `/v2` request that ended in 401, 403 or 404 on a resource id
  // the caller named (`middleware/error-handler.ts`, `failureAudit`).
  API_REQUEST: "api-request",
} as const;

export const AUDIT_STATUS = {
  SUCCESS: "success",
  FAILURE: "failure",
} as const;

export const AUDIT_SOURCE = {
  APP: "app",
  API: "api",
} as const;

// ─── Names a build adds ────────────────────────────────────────────

/**
 * The resource and source names a build writes on top of the shared ones. A
 * build declares them by augmenting these two interfaces (key to stored
 * string) and passes the same names at boot (`ApiHooks.auditNames`). Empty
 * here: shared code writes none of them.
 *
 * Stored rows are read back as plain strings on every build, so a row
 * written under a name this build lacks still lists as it was stored.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled by module augmentation
export interface BuildAuditResources {}
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled by module augmentation
export interface BuildAuditSources {}

export interface AuditNames {
  resources: Readonly<Record<string, string>>;
  sources: Readonly<Record<string, string>>;
}

const sharedAuditNames = (): AuditNames =>
  Object.freeze({
    resources: Object.freeze({ ...AUDIT_RESOURCES }),
    sources: Object.freeze({ ...AUDIT_SOURCE }),
  });

let auditNames: AuditNames = sharedAuditNames();

/**
 * Installed by `ensureEditionDefaults`, and by tests. The build's names are
 * added to the shared ones, never in place of them: a key or a stored
 * string the shared list already has is refused, so a build cannot change
 * what a shared name means. `null` resets to the shared names.
 */
export const initAuditNames = (names: AuditNames | null): void => {
  const shared = sharedAuditNames();
  if (names === null) {
    auditNames = shared;
    return;
  }
  for (const kind of ["resources", "sources"] as const) {
    const taken = new Set(Object.values(shared[kind]));
    for (const [key, stored] of Object.entries(names[kind])) {
      if (key in shared[kind] || taken.has(stored)) {
        throw new Error(`audit ${kind}: ${key} is a shared name`);
      }
    }
  }
  auditNames = Object.freeze({
    resources: Object.freeze({ ...shared.resources, ...names.resources }),
    sources: Object.freeze({ ...shared.sources, ...names.sources }),
  });
};

/** Every resource and source name this process writes. */
export const getAuditNames = (): AuditNames => auditNames;

// ─── Types (derived from constants) ───────────────────────────────────────────

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];
export type AuditResource =
  | (typeof AUDIT_RESOURCES)[keyof typeof AUDIT_RESOURCES]
  | BuildAuditResources[keyof BuildAuditResources];
export type AuditStatus = (typeof AUDIT_STATUS)[keyof typeof AUDIT_STATUS];
export type AuditSource =
  | (typeof AUDIT_SOURCE)[keyof typeof AUDIT_SOURCE]
  | BuildAuditSources[keyof BuildAuditSources];

// ─── Service ──────────────────────────────────────────────────────────────────

/**
 * Who acted. A row has exactly one actor, and the database holds it to
 * that (CHECKs on `audit_logs`): a person, an identity, or a platform
 * service acting on its own authority. Only a person's row names a person.
 */
interface PersonActor {
  userId: string;
  userEmail: string;
  identityId?: never;
}
interface IdentityActor {
  identityId: string;
  userId?: never;
  userEmail?: never;
}
/** `systemActor` is the service's stable kebab-case id. */
interface SystemActor {
  systemActor: string;
}

interface AuditEventFields {
  workspaceId?: string;
  organizationId?: string;
  action: AuditAction;
  resource: AuditResource;
  status: AuditStatus;
  source?: AuditSource;
  metadata?: Prisma.InputJsonValue;
}

/** A row a caller wrote: a person, or an identity. */
export type AuditEventParams = AuditEventFields & (PersonActor | IdentityActor);

/**
 * The key a person's call was made with, for an audit row's metadata: a
 * managing key, or a device key acting as its person. Ids only.
 * `viaKeyId: null` is a signed-in session.
 */
export const viaKeyOf = (caller: {
  keyId?: string;
  device?: { keyId: string };
}): { viaKeyId: string | null } | { viaDeviceKeyId: string } =>
  caller.device
    ? { viaDeviceKeyId: caller.device.keyId }
    : { viaKeyId: caller.keyId ?? null };

/**
 * A row the platform wrote on its own. Always inside one organization, and
 * never through `withAudit` and its kin: it goes through
 * `writeSystemAuditRowOrThrow`.
 */
export type SystemAuditParams = AuditEventFields & { organizationId: string };

type AuditRow = AuditEventParams | (SystemAuditParams & SystemActor);

const log = logger.child({ component: "audit" });

/** The stable message of a row the ownership check refused. */
export const AUDIT_REFUSED_MESSAGE =
  "audit row refused: ids not owned by the actor";

/** The ids of a row, and nothing else: safe to log. */
const idsOf = (row: AuditRow) => ({
  ...("systemActor" in row
    ? { systemActor: row.systemActor }
    : row.identityId !== undefined
      ? { identityId: row.identityId }
      : { userId: row.userId }),
  organizationId: row.organizationId ?? null,
  workspaceId: row.workspaceId ?? null,
  action: row.action,
  resource: row.resource,
});

/** The four actor columns of a row. Exactly one actor is set. */
const actorColumns = (
  row: AuditRow,
): {
  actorKind: "user" | "identity" | "system";
  userId: string | null;
  userEmail: string | null;
  identityId: string | null;
  systemActor: string | null;
} => {
  const none = {
    userId: null,
    userEmail: null,
    identityId: null,
    systemActor: null,
  };
  if ("systemActor" in row) {
    return { ...none, actorKind: "system", systemActor: row.systemActor };
  }
  if (row.identityId !== undefined) {
    return { ...none, actorKind: "identity", identityId: row.identityId };
  }
  return {
    ...none,
    actorKind: "user",
    userId: row.userId,
    userEmail: row.userEmail,
  };
};

/**
 * Writes one row only when its ids belong to its actor, in one statement
 * (the gateway's `record_connection_test` pattern). The `WHERE` holds the
 * check for each kind of actor, and the row's own kind picks one:
 *
 *   - a person: `organizationId` set, they hold a non-suspended membership
 *     in it. `workspaceId` set, the vault exists, sits in `organizationId`
 *     when that is set, and they hold a non-suspended membership in its
 *     organization. Neither set (account-level rows): written.
 *   - an identity: it is live, in `organizationId` when that is set, and
 *     the vault named sits in the identity's organization. A vault's
 *     identity names no vault but its own. A row with no scope is refused.
 *   - the system: the organization exists, and the vault named sits in it.
 *
 * A row that names a vault and no organization stores the vault's
 * organization, the one the check above proved, so every row of a vault
 * can be read through `(organization_id, created_at)`.
 *
 * It is one fixed statement, with no SQL built in pieces, so a suite that
 * mocks the database needs only `$executeRaw`.
 *
 * Returns false when the check refused the row (0 rows inserted). Database
 * errors are thrown to the caller. Every value is a bound parameter.
 */
const insertOwnedAuditRow = async (
  client: Prisma.TransactionClient,
  row: AuditRow,
): Promise<boolean> => {
  const actor = actorColumns(row);
  const organizationId = row.organizationId ?? null;
  const workspaceId = row.workspaceId ?? null;
  const source = row.source ?? AUDIT_SOURCE.APP;
  // `null` keeps today's stored value for a row with no metadata (a JSON
  // null, which is what `Prisma.JsonNull` wrote).
  const metadata = JSON.stringify(row.metadata ?? null);
  const inserted = await client.$executeRaw`
    INSERT INTO audit_logs
      (id, vault_id, organization_id, user_id, user_email, action,
       resource, status, source, metadata, actor_kind, system_actor,
       identity_id, created_at)
    SELECT ${randomUUID()}, ${workspaceId},
           COALESCE(${organizationId}::text,
                    (SELECT w.organization_id FROM vaults w
                     WHERE w.id = ${workspaceId})),
           ${actor.userId},
           ${actor.userEmail}, ${row.action}, ${row.resource},
           ${row.status}, ${source}, ${metadata}::jsonb, ${actor.actorKind},
           ${actor.systemActor}, ${actor.identityId}, now()
    WHERE CASE ${actor.actorKind}::text
      WHEN 'system' THEN
        EXISTS (SELECT 1 FROM organizations o WHERE o.id = ${organizationId})
        AND (${workspaceId}::text IS NULL OR EXISTS (
              SELECT 1 FROM vaults w
              WHERE w.id = ${workspaceId}
                AND w.organization_id = ${organizationId}))
      WHEN 'identity' THEN
        (${organizationId}::text IS NOT NULL
         OR ${workspaceId}::text IS NOT NULL)
        AND EXISTS (
          SELECT 1 FROM identities i
          WHERE i.id = ${actor.identityId} AND i.deleted_at IS NULL
            AND (${organizationId}::text IS NULL
                 OR i.organization_id = ${organizationId})
            AND (${workspaceId}::text IS NULL OR (
                  (i.vault_id IS NULL OR i.vault_id = ${workspaceId})
                  AND EXISTS (
                    SELECT 1 FROM vaults w
                    WHERE w.id = ${workspaceId}
                      AND w.organization_id = i.organization_id))))
      ELSE
        (${organizationId}::text IS NULL OR EXISTS (
              SELECT 1 FROM organization_members m
              WHERE m.organization_id = ${organizationId}
                AND m.user_id = ${actor.userId} AND m.status <> 'suspended'))
        AND (${workspaceId}::text IS NULL OR EXISTS (
              SELECT 1 FROM vaults w
              JOIN organization_members m
                ON m.organization_id = w.organization_id
               AND m.user_id = ${actor.userId} AND m.status <> 'suspended'
              WHERE w.id = ${workspaceId}
                AND (${organizationId}::text IS NULL
                     OR w.organization_id = ${organizationId})))
      END`;
  return inserted > 0;
};

const writeRowOrThrow = async (
  client: Prisma.TransactionClient,
  row: AuditRow,
): Promise<void> => {
  let written: boolean;
  try {
    written = await insertOwnedAuditRow(client, row);
  } catch (err) {
    log.error({ err, ...idsOf(row) }, "failed to write audit log");
    throw err;
  }
  if (!written) {
    log.warn(idsOf(row), AUDIT_REFUSED_MESSAGE);
    throw new ServiceError("FORBIDDEN", "Not allowed.");
  }
};

/**
 * The fail-closed write: inside the caller's transaction when given one.
 * A refused row throws FORBIDDEN (the ids name a tenant the actor is not
 * in, which is what a 403 means here), and a database error is rethrown,
 * so the transaction around it rolls back.
 */
export const writeAuditRowOrThrow = (
  client: Prisma.TransactionClient,
  params: AuditEventParams,
): Promise<void> => writeRowOrThrow(client, params);

/**
 * The same fail-closed write for a row a platform service wrote on its own
 * authority (`actorKind: "system"`, `systemActor` names it), such as the
 * daily clean-up. It names no person. It is written when its organization
 * exists and the vault it names is in it.
 */
export const writeSystemAuditRowOrThrow = (
  client: Prisma.TransactionClient,
  params: SystemAuditParams,
  systemActor: string,
): Promise<void> => writeRowOrThrow(client, { ...params, systemActor });

/**
 * Many system rows of ONE organization in one statement: the same row but
 * for the vault it names (or none) and its metadata. For a write that ends
 * or changes many things at once, where a statement a row would be a round
 * trip a row. The same ownership rule as one row: the organization exists,
 * and each vault named is in it. A row whose vault is not is left out.
 * Answers how many were written, and a database error is thrown, so the
 * transaction around it rolls back.
 */
export const writeSystemAuditRows = async (
  client: Prisma.TransactionClient,
  shared: Omit<SystemAuditParams, "workspaceId" | "metadata">,
  rows: readonly {
    /** null: the row names its organization and no vault. */
    workspaceId: string | null;
    metadata: Prisma.InputJsonValue;
  }[],
  systemActor: string,
): Promise<number> => {
  if (rows.length === 0) return 0;
  const ids = rows.map(() => randomUUID());
  const vaultIds = rows.map((row) => row.workspaceId);
  const metadata = rows.map((row) => JSON.stringify(row.metadata));
  const source = shared.source ?? AUDIT_SOURCE.APP;
  return client.$executeRaw`
    INSERT INTO audit_logs
      (id, vault_id, organization_id, action, resource, status, source,
       metadata, actor_kind, system_actor, created_at)
    SELECT r.id, w.id, o.id, ${shared.action},
           ${shared.resource}, ${shared.status}, ${source},
           r.metadata::jsonb, 'system', ${systemActor}, now()
      FROM unnest(${ids}::text[], ${vaultIds}::text[], ${metadata}::text[])
           AS r(id, vault_id, metadata)
      JOIN organizations o ON o.id = ${shared.organizationId}
      LEFT JOIN vaults w
        ON w.id = r.vault_id AND w.organization_id = o.id
     WHERE r.vault_id IS NULL OR w.id IS NOT NULL`;
};

const logAuditEvent = async (
  params: AuditEventParams,
  failClosed = false,
): Promise<void> => {
  if (failClosed) {
    await writeAuditRowOrThrow(db, params);
    return;
  }
  // Best effort: a lost or refused row never fails the call.
  try {
    const written = await insertOwnedAuditRow(db, params);
    if (!written) log.warn(idsOf(params), AUDIT_REFUSED_MESSAGE);
  } catch (err) {
    log.error({ err, ...idsOf(params) }, "failed to write audit log");
  }
};

// ─── HOF Wrapper ──────────────────────────────────────────────────────────────

export type AuditParams = Omit<AuditEventFields, "status"> & {
  status?: AuditStatus;
} & (PersonActor | IdentityActor);

/**
 * The resources whose every write changes one vault and nothing outside
 * it. A row of one of these that names a vault flushes that vault only.
 * An agent session lives on one vault, and sessions start and end all
 * day: flushing the organization for each would empty every vault's
 * cache for one vault's session.
 */
const ONE_VAULT_RESOURCES: ReadonlySet<string> = new Set([
  AUDIT_RESOURCES.AGENT_SESSION,
  // A machine identity reaches its one vault. A device's rows name no
  // vault, so they flush its organization.
  AUDIT_RESOURCES.IDENTITY,
  AUDIT_RESOURCES.AUTH_KEY,
]);

/**
 * The gateway cache flush for a row's scope. Bounded, never throws. By
 * scope, through the gateway's door for the api: nothing of the caller and
 * no key is sent. A row that names a vault flushes it. The organization
 * is flushed too, unless the row's resource never reaches past its vault.
 */
const flushAfterCommit = async (params: AuditParams): Promise<void> => {
  const oneVault =
    Boolean(params.workspaceId) && ONE_VAULT_RESOURCES.has(params.resource);
  await Promise.all([
    params.workspaceId &&
      flushGatewayCache({ workspaceId: params.workspaceId }),
    params.organizationId &&
      !oneVault &&
      flushGatewayCache({ organizationId: params.organizationId }),
  ]);
};

/**
 * Wraps a service call with audit logging.
 * Logs SUCCESS by default, but status can be overridden via getAuditParams.
 *
 * @param action - The service call to execute
 * @param getAuditParams - Function that returns audit params (receives action result)
 * @returns The result of the action
 *
 * @example
 * return withAudit(
 *   () => createSecretService(workspaceId, input),
 *   (secret) => ({
 *     workspaceId, userId,
 *     action: AUDIT_ACTIONS.CREATE,
 *     resource: AUDIT_RESOURCES.SECRET,
 *     metadata: { secretId: secret.id },
 *   })
 * );
 */
export const withAudit = async <T>(
  action: () => Promise<T>,
  getAuditParams: (result: T) => AuditParams,
): Promise<T> => {
  const result = await action();
  const params = getAuditParams(result);
  await logAuditEvent({
    status: AUDIT_STATUS.SUCCESS,
    ...params,
  });
  // Awaited (bounded, never throws): a caller's next step may depend on the
  // gateway no longer serving the old state. always-allow moves a tool to
  // allow and then releases the held request, whose follow-up must see it.
  await flushAfterCommit(params);
  return result;
};

/**
 * Fail closed, for sensitive changes: credentials, policy and grants,
 * membership. The action runs in a
 * transaction, and its audit row is written in that same transaction with
 * the ownership check. If the row cannot be written, or the check refuses
 * it, the transaction rolls back and the caller gets the error (a 500, or
 * the refusal's 403): the change never happens without its record.
 *
 * The gateway cache flush runs only AFTER the commit, never inside.
 * `withAudit` stays as it is for every other change.
 *
 * `getAuditParams` answers null when the action changed nothing: no row is
 * written then, and the gateway is not told.
 *
 * `options` are the transaction's limits. Left out, they are Prisma's own
 * (five seconds). A caller whose action publishes a vault's whole draft
 * passes `VAULT_POLICY_TX_OPTIONS`, as that work grows with the vault.
 */
export const withAuditTx = async <T>(
  action: (tx: Prisma.TransactionClient) => Promise<T>,
  getAuditParams: (result: T) => AuditParams | null,
  options?: { timeout?: number; maxWait?: number },
): Promise<T> => {
  const { result, params } = await db.$transaction(async (tx) => {
    const result = await action(tx);
    const params = getAuditParams(result);
    // null: the action found nothing to change (another call did it
    // first), so there is nothing to record and nothing to flush.
    if (params) {
      await writeAuditRowOrThrow(tx, {
        status: AUDIT_STATUS.SUCCESS,
        ...params,
      });
    }
    return { result, params };
  }, options);
  if (params) await flushAfterCommit(params);
  return result;
};

/**
 * Runs `work` in the caller's transaction when one is given, else in a new
 * one. For services that open their own transaction and must also run
 * inside `withAuditTx`'s (Prisma has no nested transactions).
 */
export const inTx = <T>(
  tx: Prisma.TransactionClient | undefined,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> => (tx ? work(tx) : db.$transaction(work));

/**
 * Like `withAudit`, but the row is written BEFORE the action, for an
 * action that cannot be rolled back. One that ends the actor's own
 * membership (leaving an organization, removing yourself): written after,
 * the ownership check would refuse it, because the actor is no longer a
 * member. Or a change another service makes and writes (the gateway pairs
 * or drops a secret manager), which cannot share our transaction. If
 * the action then fails, the row stays and still says success (there is
 * no "attempt" status); its metadata says what was tried, and the
 * caller's log is the source of truth for the outcome.
 *
 * `failClosed`: a refused or failed row throws, so the action never runs
 * without its record. Used for member removal, which spans several
 * transactions and a sign-out call, so it cannot sit inside `withAuditTx`,
 * and for source changes.
 *
 * `changedNothing`: tells an error known to have changed nothing (the
 * other service answered no) from one that may have (it timed out). For
 * the first, a failure row follows, so the trail says the attempt failed.
 * Any other error leaves the success row alone: the change may stand.
 */
export const withAuditFirst = async <T>(
  params: AuditParams,
  action: () => Promise<T>,
  options: {
    failClosed?: boolean;
    changedNothing?: (err: unknown) => boolean;
  } = {},
): Promise<T> => {
  await logAuditEvent(
    { status: AUDIT_STATUS.SUCCESS, ...params },
    options.failClosed,
  );
  let result: T;
  try {
    result = await action();
  } catch (err) {
    // Best effort: the caller gets the action's own error either way.
    if (options.changedNothing?.(err)) {
      await logAuditEvent({ ...params, status: AUDIT_STATUS.FAILURE });
    }
    throw err;
  }
  await flushAfterCommit(params);
  return result;
};

/**
 * Record a single audit event directly (status defaults to SUCCESS).
 *
 * Use when the audited state change is conditional or has already happened, so
 * the `withAudit` HOF — which always logs and flushes the gateway cache around a
 * wrapped call — doesn't fit. Example: auditing a role mapping only when it
 * changed a role. Best-effort by default.
 * Sensitive read overrides opt into `failClosed` so a failed audit write
 * prevents their response from releasing private content.
 */
export const recordAuditEvent = async (
  params: AuditParams,
  options: { failClosed?: boolean } = {},
): Promise<void> => {
  await logAuditEvent(
    {
      ...params,
      status: params.status ?? AUDIT_STATUS.SUCCESS,
    },
    options.failClosed,
  );
};
