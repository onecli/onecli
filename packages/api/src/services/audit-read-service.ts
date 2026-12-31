import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import type { AfterPositionWhere } from "../lib/openapi/cursor";

/**
 * Reads of the audit log for one organization. The caller passes the fence
 * it may see: every row of the organization, or only the rows one person
 * wrote. Never rows of another organization, never rows older than
 * `notBefore`.
 */

export interface AuditReadFence {
  organizationId: string;
  /** Set: only rows this person wrote. */
  onlyUserId?: string;
  /** The oldest row the organization may read (its retention). */
  notBefore: Date;
}

export interface AuditReadFilters {
  action?: string;
  resource?: string;
  actor?: string;
  since?: Date;
  until?: Date;
}

export interface AuditReadPage {
  where: AfterPositionWhere | Record<string, never>;
  orderBy: [{ createdAt: "desc" }, { id: "desc" }];
  take: number;
}

const auditRowSelect = {
  id: true,
  createdAt: true,
  action: true,
  resource: true,
  status: true,
  source: true,
  actorKind: true,
  systemActor: true,
  identityId: true,
  userId: true,
  userEmail: true,
  workspaceId: true,
  metadata: true,
} as const satisfies Prisma.AuditLogSelect;

export type AuditRow = Prisma.AuditLogGetPayload<{
  select: typeof auditRowSelect;
}> & {
  /** The name of the identity that acted. null: no identity, or its row is gone. */
  identityName: string | null;
};

/**
 * The names of the identities a page of rows names, read once for the page
 * and inside the organization. A deleted identity keeps its row, so its
 * name still shows.
 */
const identityNames = async (
  organizationId: string,
  ids: readonly string[],
): Promise<Map<string, string>> => {
  if (ids.length === 0) return new Map();
  const identities = await db.identity.findMany({
    where: { organizationId, id: { in: [...new Set(ids)] } },
    select: { id: true, name: true },
  });
  return new Map(identities.map(({ id, name }) => [id, name]));
};

/** The later of two moments. */
const later = (a: Date, b: Date | undefined): Date =>
  b && b.getTime() > a.getTime() ? b : a;

export const listAuditRows = async (
  fence: AuditReadFence,
  filters: AuditReadFilters,
  page: AuditReadPage,
): Promise<AuditRow[]> => {
  const rows = await db.auditLog.findMany({
    where: {
      AND: [
        page.where,
        {
          // A row is the organization's when it names it, or when its vault
          // sits in it.
          OR: [
            { organizationId: fence.organizationId },
            { workspace: { organizationId: fence.organizationId } },
          ],
        },
        // Only a person's row is "their own" row, or a row of that actor.
        fence.onlyUserId ? { userId: fence.onlyUserId, actorKind: "user" } : {},
        {
          createdAt: {
            gte: later(fence.notBefore, filters.since),
            ...(filters.until ? { lte: filters.until } : {}),
          },
        },
        filters.action ? { action: filters.action } : {},
        filters.resource ? { resource: filters.resource } : {},
        filters.actor ? { userId: filters.actor, actorKind: "user" } : {},
      ],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: auditRowSelect,
  });
  const names = await identityNames(
    fence.organizationId,
    rows.flatMap((row) => row.identityId ?? []),
  );
  return rows.map((row) => ({
    ...row,
    identityName: row.identityId ? (names.get(row.identityId) ?? null) : null,
  }));
};
