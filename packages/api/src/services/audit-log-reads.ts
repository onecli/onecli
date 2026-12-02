import { db } from "@onecli/db";

/** One audit row as a person's log lists it. */
export interface AuditLogEntry {
  id: string;
  action: string;
  service: string;
  status: string;
  source: string;
  userEmail: string;
  /**
   * Who acted. `service` rows were written by a platform service
   * (`serviceActor` names it); their `userEmail` is the org owner anchoring
   * the row's FK, not the actor, and must never be shown as one.
   */
  actorKind: "user" | "service";
  serviceActor: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  organizationName: string | null;
  scope: "workspace" | "organization";
  metadata: unknown;
  createdAt: Date;
}

const notSuspended = (userId: string) => ({
  members: { some: { userId, status: { not: "suspended" } } },
});

/**
 * The newest 100 audit rows of every organization the person is an active
 * member of, from `since` on. Action, service and source come back as
 * stored, so a row reads the same on every build, whatever names it has.
 */
export const listAuditLogs = async (
  userId: string,
  since: Date,
): Promise<AuditLogEntry[]> => {
  const logs = await db.auditLog.findMany({
    where: {
      createdAt: { gte: since },
      OR: [
        { workspace: { organization: notSuspended(userId) } },
        { organization: notSuspended(userId) },
      ],
    },
    select: {
      id: true,
      workspaceId: true,
      action: true,
      service: true,
      status: true,
      source: true,
      userEmail: true,
      actorKind: true,
      serviceActor: true,
      metadata: true,
      createdAt: true,
      workspace: { select: { name: true } },
      organization: { select: { name: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 100,
  });

  return logs.map((l) => ({
    id: l.id,
    action: l.action,
    service: l.service,
    status: l.status,
    source: l.source,
    // A service row's user columns only anchor the FK: the owner's email is
    // not the actor and must not even reach the client. Anything that is
    // not exactly `user` is treated as a service row (fail closed).
    actorKind:
      l.actorKind === "user" ? ("user" as const) : ("service" as const),
    userEmail: l.actorKind === "user" ? l.userEmail : "",
    serviceActor: l.actorKind === "user" ? null : l.serviceActor,
    workspaceId: l.workspaceId,
    workspaceName: l.workspace?.name ?? null,
    organizationName: l.organization?.name ?? null,
    scope: l.workspaceId ? ("workspace" as const) : ("organization" as const),
    metadata: l.metadata,
    createdAt: l.createdAt,
  }));
};
