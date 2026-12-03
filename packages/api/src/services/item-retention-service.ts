import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { logger } from "../lib/logger";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  writeAuditRowOrThrow,
  writeServiceAuditRowOrThrow,
} from "./audit-service";
import type { AuditEventParams } from "./audit-service";
import { lockScope, publishDraftInTx } from "./policy-service";
import { PERMISSION_SOURCE } from "./permission-service";

/**
 * Destroy: the end of a deleted item. The row goes
 * for good, with its versions and links (their foreign keys cascade), and
 * the item's own permission rules are removed from its vault's draft, then
 * the vault republishes, so no rule row names it any more.
 *
 * Only a deleted item can be destroyed: a person deletes first, then
 * destroys from "Recently deleted", or the daily job destroys it 30 days
 * after the delete.
 *
 * Each item is one transaction: the row is deleted with a `WHERE` that still
 * requires it to be deleted (and, for the job, older than the cutoff), and
 * the DESTROY audit row is written only when that delete removed a row. Two
 * runs at once (two api-server replicas) never destroy or audit twice: the
 * second finds no row. The audit row keeps the item's id and name.
 */

/** Days a deleted item stays restorable before the job destroys it. */
export const RETENTION_DAYS = 30;

/** The service actor of a destroy the daily job does on its own. */
export const RETENTION_SERVICE_ACTOR = "retention";

export interface DeletedItemRef {
  table: "secret" | "connection";
  id: string;
  /** The vault (workspace) it is in. */
  vaultId: string;
  organizationId: string;
  /** A key's name, an app's label (or its provider). */
  name: string;
}

/** Who destroys: a person, or the daily job. */
export type Destroyer =
  | { kind: "user"; userId: string; userEmail: string }
  | { kind: "retention" };

const auditServiceOf = (table: DeletedItemRef["table"]) =>
  table === "secret" ? AUDIT_SERVICES.SECRET : AUDIT_SERVICES.APP_CONNECTION;

/**
 * Removes one deleted item in one transaction, its permission rules with
 * it, and writes its DESTROY row. `before`: only when it was deleted before
 * this moment (the job's cutoff). Returns false, writing nothing, when the
 * row is gone, live again, or newer than `before`.
 */
export const destroyDeletedItem = async (
  item: DeletedItemRef,
  by: Destroyer,
  before?: Date,
): Promise<boolean> => {
  const destroyed = await db.$transaction(async (tx) => {
    const base = { scope: "workspace" as const, workspaceId: item.vaultId };
    // The vault's policy lock first, as every permission writer takes it.
    await lockScope(tx, base);
    const where = {
      id: item.id,
      workspaceId: item.vaultId,
      scope: "workspace",
      deletedAt: before ? { lt: before } : { not: null },
    };
    const { count } =
      item.table === "secret"
        ? await tx.secret.deleteMany({ where })
        : await tx.appConnection.deleteMany({ where });
    if (count === 0) return false;
    await tx.policyRuleV2.deleteMany({
      where: {
        ...base,
        status: "draft",
        source: PERMISSION_SOURCE,
        targets: {
          some:
            item.table === "secret"
              ? { secretId: item.id }
              : { appConnectionId: item.id },
        },
      },
    });
    await publishDraftInTx(tx, base, by.kind === "user" ? by.userId : null);
    await writeDestroyRow(tx, item, by);
    return true;
  });
  if (destroyed) {
    // By scope through the gateway's door for the api, as the audit
    // wrapper flushes every other write: nothing of a caller is sent.
    await Promise.all([
      flushGatewayCache({ workspaceId: item.vaultId }),
      flushGatewayCache({ organizationId: item.organizationId }),
    ]);
  }
  return destroyed;
};

const writeDestroyRow = async (
  tx: Prisma.TransactionClient,
  item: DeletedItemRef,
  by: Destroyer,
): Promise<void> => {
  // Ids and the name only, never a value.
  const metadata: Prisma.InputJsonObject = {
    itemId: item.id,
    vaultId: item.vaultId,
    name: item.name,
  };
  const row = {
    organizationId: item.organizationId,
    workspaceId: item.vaultId,
    action: AUDIT_ACTIONS.DESTROY,
    service: auditServiceOf(item.table),
    status: AUDIT_STATUS.SUCCESS,
    metadata,
  } satisfies Omit<AuditEventParams, "userId" | "userEmail">;
  if (by.kind === "user") {
    await writeAuditRowOrThrow(tx, {
      ...row,
      userId: by.userId,
      userEmail: by.userEmail,
      source: AUDIT_SOURCE.API,
    });
    return;
  }
  // The job acts on its own authority. The user columns are required, so
  // they carry the organization's earliest owner, as the vault move's row
  // does, and no reader presents that owner as having acted. With no
  // active owner the row cannot be written, the transaction rolls back,
  // and the item waits for the next run.
  const owner = await tx.organizationMember.findFirst({
    where: {
      organizationId: item.organizationId,
      role: "owner",
      status: { not: "suspended" },
    },
    orderBy: [{ createdAt: "asc" }, { userId: "asc" }],
    select: { userId: true, userEmail: true },
  });
  if (!owner) throw new Error("retention: no active owner");
  await writeServiceAuditRowOrThrow(
    tx,
    {
      ...row,
      userId: owner.userId,
      userEmail: owner.userEmail,
      source: AUDIT_SOURCE.APP,
    },
    RETENTION_SERVICE_ACTOR,
  );
};

/** How many expired items one run reads per table and page. */
const PAGE = 200;

/**
 * Every vault item deleted before `cutoff`, oldest first, a page at a
 * time. Sees deleted rows on purpose: it is the job that destroys them.
 */
const expiredItems = async (
  cutoff: Date,
  after: { secret: string; connection: string },
): Promise<DeletedItemRef[]> => {
  const where = {
    scope: "workspace",
    workspaceId: { not: null },
    deletedAt: { lt: cutoff },
  };
  const [secrets, connections] = await Promise.all([
    db.secret.findMany({
      where: { ...where, id: { gt: after.secret } },
      select: {
        id: true,
        name: true,
        workspaceId: true,
        workspace: { select: { organizationId: true } },
      },
      orderBy: { id: "asc" },
      take: PAGE,
    }),
    db.appConnection.findMany({
      where: { ...where, id: { gt: after.connection } },
      select: {
        id: true,
        label: true,
        provider: true,
        workspaceId: true,
        workspace: { select: { organizationId: true } },
      },
      orderBy: { id: "asc" },
      take: PAGE,
    }),
  ]);
  const refs: DeletedItemRef[] = [];
  for (const s of secrets) {
    if (!s.workspaceId || !s.workspace) continue;
    refs.push({
      table: "secret",
      id: s.id,
      vaultId: s.workspaceId,
      organizationId: s.workspace.organizationId,
      name: s.name,
    });
  }
  for (const c of connections) {
    if (!c.workspaceId || !c.workspace) continue;
    refs.push({
      table: "connection",
      id: c.id,
      vaultId: c.workspaceId,
      organizationId: c.workspace.organizationId,
      name: c.label ?? c.provider,
    });
  }
  return refs;
};

export interface RetentionRun {
  destroyed: number;
  /** Items whose destroy failed this run; they wait for the next. */
  failed: number;
}

/**
 * Destroys every vault item deleted more than RETENTION_DAYS ago, each in
 * its own transaction and audited by the service actor `retention`. A
 * failure is logged with ids only and the run goes on with the next item.
 */
export const destroyExpiredItems = async (
  now: Date = new Date(),
): Promise<RetentionRun> => {
  const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
  const run: RetentionRun = { destroyed: 0, failed: 0 };
  const after = { secret: "", connection: "" };
  for (;;) {
    const page = await expiredItems(cutoff, after);
    if (page.length === 0) return run;
    for (const item of page) {
      try {
        if (await destroyDeletedItem(item, { kind: "retention" }, cutoff)) {
          run.destroyed++;
        }
      } catch (err) {
        run.failed++;
        logger.error(
          { err, itemId: item.id, organizationId: item.organizationId },
          "retention: could not destroy an item",
        );
      }
      if (item.table === "secret") after.secret = item.id;
      else after.connection = item.id;
    }
  }
};

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The daily destroy, started once by the api-server: shortly after boot,
 * then every 24 hours. Timers are unref'd so they never hold the process.
 * The same shape as `startIdempotencyCleanup`.
 */
export const startItemRetention = (): (() => void) => {
  const run = () =>
    destroyExpiredItems()
      .then(({ destroyed, failed }) => {
        if (destroyed > 0 || failed > 0)
          logger.info(
            { destroyed, failed },
            "retention: deleted items destroyed",
          );
      })
      .catch((err: unknown) =>
        logger.error({ err }, "retention: the daily destroy failed"),
      );
  const first = setTimeout(run, 60_000);
  first.unref();
  const interval = setInterval(run, DAY_MS);
  interval.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
};
