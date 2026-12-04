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
  // An item's value was replaced: a person set a new one, or the gateway
  // refreshed a token (actor kind `service`, service actor `gateway`).
  ROTATE: "rotate",
  // An item went from one vault to another (metadata: fromVaultId, vaultId).
  MOVE: "move",
  // An earlier version of a key was put back as its value (metadata:
  // itemId, fromVersion, version).
  RESTORE: "restore",
  // An item removed for good with its versions, by a person or by the
  // daily retention job (service actor `retention`). Metadata keeps the
  // item's id and name, so the history still names what went.
  DESTROY: "destroy",
} as const;

export const AUDIT_SERVICES = {
  AGENT: "agent",
  SECRET: "secret",
  // The priority-ordered rule model (policy_rules). Old rows with the
  // retired `rule` service still render: the log table maps the raw string.
  POLICY: "policy",
  // Agent to credential grants, compiled into source:"grant" policy rules.
  GRANT: "grant",
  API_KEY: "api-key",
  // A vault's connect token: made, replaced or turned off. Ids only.
  CONNECT_TOKEN: "connect-token",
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
 * The service and source names a build writes on top of the shared ones. A
 * build declares them by augmenting these two interfaces (key to stored
 * string) and passes the same names at boot (`ApiHooks.auditNames`). Empty
 * here: shared code writes none of them.
 *
 * Stored rows are read back as plain strings on every build, so a row
 * written under a name this build lacks still lists as it was stored.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled by module augmentation
export interface BuildAuditServices {}
// eslint-disable-next-line @typescript-eslint/no-empty-object-type -- filled by module augmentation
export interface BuildAuditSources {}

export interface AuditNames {
  services: Readonly<Record<string, string>>;
  sources: Readonly<Record<string, string>>;
}

const sharedAuditNames = (): AuditNames =>
  Object.freeze({
    services: Object.freeze({ ...AUDIT_SERVICES }),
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
  for (const kind of ["services", "sources"] as const) {
    const taken = new Set(Object.values(shared[kind]));
    for (const [key, stored] of Object.entries(names[kind])) {
      if (key in shared[kind] || taken.has(stored)) {
        throw new Error(`audit ${kind}: ${key} is a shared name`);
      }
    }
  }
  auditNames = Object.freeze({
    services: Object.freeze({ ...shared.services, ...names.services }),
    sources: Object.freeze({ ...shared.sources, ...names.sources }),
  });
};

/** Every service and source name this process writes. */
export const getAuditNames = (): AuditNames => auditNames;

// ─── Types (derived from constants) ───────────────────────────────────────────

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS];
export type AuditService =
  | (typeof AUDIT_SERVICES)[keyof typeof AUDIT_SERVICES]
  | BuildAuditServices[keyof BuildAuditServices];
export type AuditStatus = (typeof AUDIT_STATUS)[keyof typeof AUDIT_STATUS];
export type AuditSource =
  | (typeof AUDIT_SOURCE)[keyof typeof AUDIT_SOURCE]
  | BuildAuditSources[keyof BuildAuditSources];

// ─── Service ──────────────────────────────────────────────────────────────────

export interface AuditEventParams {
  workspaceId?: string;
  organizationId?: string;
  userId: string;
  userEmail: string;
  action: AuditAction;
  service: AuditService;
  status: AuditStatus;
  source?: AuditSource;
  metadata?: Prisma.InputJsonValue;
}
// `actorKind` / `serviceActor` are deliberately NOT on this type: a row
// written through it is a person's (`actorKind` keeps its `user` default).
// A platform service's row goes through `writeServiceAuditRowOrThrow`.

const log = logger.child({ component: "audit" });

/** The stable message of a row the ownership check refused. */
export const AUDIT_REFUSED_MESSAGE =
  "audit row refused: ids not owned by the actor";

/** The ids of a row, and nothing else: safe to log. */
const idsOf = (params: AuditEventParams) => ({
  userId: params.userId,
  organizationId: params.organizationId ?? null,
  workspaceId: params.workspaceId ?? null,
  action: params.action,
  service: params.service,
});

/**
 * Writes one row only when its ids belong to the actor, in one statement
 * (the gateway's `record_connection_test` pattern):
 *
 *   - `organizationId` set: the actor holds a non-suspended membership in it;
 *   - `workspaceId` set: the workspace exists, sits in `organizationId` when
 *     that is set, and the actor holds a non-suspended membership in its
 *     organization;
 *   - neither set (account-level rows): written as before.
 *
 * Returns false when the check refused the row (0 rows inserted). Database
 * errors are thrown to the caller. Every value is a bound parameter.
 */
const insertOwnedAuditRow = async (
  client: Prisma.TransactionClient,
  params: AuditEventParams,
  serviceActor: string | null = null,
): Promise<boolean> => {
  const actorKind = serviceActor === null ? "user" : "service";
  const organizationId = params.organizationId ?? null;
  const workspaceId = params.workspaceId ?? null;
  const source = params.source ?? AUDIT_SOURCE.APP;
  // `null` keeps today's stored value for a row with no metadata (a JSON
  // null, which is what `Prisma.JsonNull` wrote).
  const metadata = JSON.stringify(params.metadata ?? null);
  const inserted = await client.$executeRaw`
    INSERT INTO audit_logs
      (id, vault_id, organization_id, user_id, user_email, action,
       service, status, source, metadata, actor_kind, service_actor,
       created_at)
    SELECT ${randomUUID()}, ${workspaceId}, ${organizationId}, ${params.userId},
           ${params.userEmail}, ${params.action}, ${params.service},
           ${params.status}, ${source}, ${metadata}::jsonb, ${actorKind},
           ${serviceActor}, now()
    WHERE (${organizationId}::text IS NULL OR EXISTS (
            SELECT 1 FROM organization_members m
            WHERE m.organization_id = ${organizationId}
              AND m.user_id = ${params.userId} AND m.status <> 'suspended'))
      AND (${workspaceId}::text IS NULL OR EXISTS (
            SELECT 1 FROM vaults w
            JOIN organization_members m
              ON m.organization_id = w.organization_id
             AND m.user_id = ${params.userId} AND m.status <> 'suspended'
            WHERE w.id = ${workspaceId}
              AND (${organizationId}::text IS NULL
                   OR w.organization_id = ${organizationId})))`;
  return inserted > 0;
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
): Promise<void> => writeRowOrThrow(client, params, null);

const writeRowOrThrow = async (
  client: Prisma.TransactionClient,
  params: AuditEventParams,
  serviceActor: string | null,
): Promise<void> => {
  let written: boolean;
  try {
    written = await insertOwnedAuditRow(client, params, serviceActor);
  } catch (err) {
    log.error({ err, ...idsOf(params) }, "failed to write audit log");
    throw err;
  }
  if (!written) {
    log.warn(idsOf(params), AUDIT_REFUSED_MESSAGE);
    throw new ServiceError("FORBIDDEN", "Not allowed.");
  }
};

/**
 * The same fail-closed write for a row a platform service wrote on its own
 * authority (`actorKind: 'service'`, `serviceActor` names it), such as the
 * vault move. The user columns still name a member the check accepts,
 * because the columns are required; no reader presents them as the actor.
 */
export const writeServiceAuditRowOrThrow = (
  client: Prisma.TransactionClient,
  params: AuditEventParams,
  serviceActor: string,
): Promise<void> => writeRowOrThrow(client, params, serviceActor);

/**
 * The member a service row's user columns name: `userId` while they are an
 * active member of the organization, else its earliest active owner. Fails
 * closed (`FORBIDDEN`) when there is neither, so nothing is written or done
 * without a row to show for it.
 */
export const serviceAuditMember = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  userId: string | null,
): Promise<{ userId: string; userEmail: string }> => {
  const active = { organizationId, status: { not: "suspended" } };
  const select = { userId: true, userEmail: true } as const;
  const named = userId
    ? await tx.organizationMember.findFirst({
        where: { ...active, userId },
        select,
      })
    : null;
  const member =
    named ??
    (await tx.organizationMember.findFirst({
      where: { ...active, role: "owner" },
      orderBy: [{ createdAt: "asc" }, { userId: "asc" }],
      select,
    }));
  if (!member) throw new ServiceError("FORBIDDEN", "Not allowed.");
  return member;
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

export type AuditParams = Omit<AuditEventParams, "status"> & {
  status?: AuditStatus;
};

/**
 * The gateway cache flush for a row's scope. Bounded, never throws. By
 * scope, through the gateway's door for the api: nothing of the caller and
 * no key is sent.
 */
const flushAfterCommit = async (params: AuditParams): Promise<void> => {
  await Promise.all([
    params.workspaceId &&
      flushGatewayCache({ workspaceId: params.workspaceId }),
    params.organizationId &&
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
 *     service: AUDIT_SERVICES.SECRET,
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
  // gateway no longer serving the old state. always-allow flips a grant and
  // then releases the held request, whose follow-up must see the new grant.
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
 * `options` are the transaction's limits. Left out, they are Prisma's own
 * (five seconds). A caller whose action publishes a vault's whole draft
 * passes `VAULT_POLICY_TX_OPTIONS`, as that work grows with the vault.
 */
export const withAuditTx = async <T>(
  action: (tx: Prisma.TransactionClient) => Promise<T>,
  getAuditParams: (result: T) => AuditParams,
  options?: { timeout?: number; maxWait?: number },
): Promise<T> => {
  const { result, params } = await db.$transaction(async (tx) => {
    const result = await action(tx);
    const params = getAuditParams(result);
    await writeAuditRowOrThrow(tx, {
      status: AUDIT_STATUS.SUCCESS,
      ...params,
    });
    return { result, params };
  }, options);
  await flushAfterCommit(params);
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
 * Like `withAudit`, but the row is written BEFORE the action. For the few
 * actions that end the actor's own membership (leaving an organization,
 * removing yourself): written after, the ownership check would refuse it,
 * because the actor is no longer a member. If the action then fails, the
 * row stays and still says success (there is no "attempt" status); its
 * metadata says what was tried, and the caller's log is the source of
 * truth for the outcome.
 *
 * `failClosed`: a refused or failed row throws, so the action never runs
 * without its record. Used for member removal, which spans several
 * transactions and a sign-out call, so it cannot sit inside `withAuditTx`.
 */
export const withAuditFirst = async <T>(
  params: AuditParams,
  action: () => Promise<T>,
  options: { failClosed?: boolean } = {},
): Promise<T> => {
  await logAuditEvent(
    { status: AUDIT_STATUS.SUCCESS, ...params },
    options.failClosed,
  );
  const result = await action();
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
