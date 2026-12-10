import { db } from "@onecli/db";
import { liveSessionWhere } from "./agent-session-live";

export const getResourceCounts = async (
  workspaceId: string,
  organizationId?: string,
) => {
  const secretWhere = (type: "generic" | "non-generic") => {
    const typeFilter =
      type === "generic"
        ? { type: "generic" as const }
        : { type: { not: "generic" } };
    if (!organizationId) return { workspaceId, ...typeFilter };
    return {
      OR: [
        { workspaceId, ...typeFilter },
        { organizationId, scope: "organization", ...typeFilter },
      ],
    };
  };

  const appWhere = organizationId
    ? {
        OR: [
          { workspaceId, status: "connected" },
          { organizationId, scope: "organization", status: "connected" },
        ],
      }
    : { workspaceId, status: "connected" };

  const [sessions, apps, llms, secrets] = await Promise.all([
    db.agentSession.count({
      // The organization is in the query itself whenever the caller has
      // one: a vault id alone is never the fence.
      where: {
        vaultId: workspaceId,
        ...(organizationId ? { organizationId } : {}),
        ...liveSessionWhere(new Date()),
      },
    }),
    db.appConnection.count({ where: { ...appWhere, deletedAt: null } }),
    db.secret.count({
      where: { ...secretWhere("non-generic"), deletedAt: null },
    }),
    db.secret.count({ where: { ...secretWhere("generic"), deletedAt: null } }),
  ]);

  return { sessions, apps, llms, secrets };
};
