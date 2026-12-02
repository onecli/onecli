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
  service?: string;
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
  service: true,
  status: true,
  source: true,
  actorKind: true,
  serviceActor: true,
  userId: true,
  userEmail: true,
  workspaceId: true,
  metadata: true,
} as const satisfies Prisma.AuditLogSelect;

export type AuditRow = Prisma.AuditLogGetPayload<{
  select: typeof auditRowSelect;
}>;

/** The later of two moments. */
const later = (a: Date, b: Date | undefined): Date =>
  b && b.getTime() > a.getTime() ? b : a;

export const listAuditRows = async (
  fence: AuditReadFence,
  filters: AuditReadFilters,
  page: AuditReadPage,
): Promise<AuditRow[]> =>
  db.auditLog.findMany({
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
        // A service row carries the owner only to anchor its user columns:
        // it is never "their own" row, nor a row of that actor.
        fence.onlyUserId ? { userId: fence.onlyUserId, actorKind: "user" } : {},
        {
          createdAt: {
            gte: later(fence.notBefore, filters.since),
            ...(filters.until ? { lte: filters.until } : {}),
          },
        },
        filters.action ? { action: filters.action } : {},
        filters.service ? { service: filters.service } : {},
        filters.actor ? { userId: filters.actor, actorKind: "user" } : {},
      ],
    },
    orderBy: page.orderBy,
    take: page.take,
    select: auditRowSelect,
  });
