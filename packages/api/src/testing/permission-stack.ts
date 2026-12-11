import type { PermissionWrite } from "../services/permission-service";
import type { NewRule } from "../services/policy-translation/types";

/** The app service a permission stack is written for. */
export interface PermissionStackTarget {
  /** The vault's access profile, the one identity of every row. */
  profileId: string;
  connectionId: string;
  provider: string;
}

/**
 * The rules `writeServicePermissionsInTx` writes for an app service, as the
 * evaluator reads them, with no database: one "Permission <tool>" row per
 * tool in the order of `write.tools`, then the service's own "Permission"
 * row last, so a tool's own level wins over it (first match). For tests
 * that prove a catalog fact through the real evaluator.
 */
export const permissionStack = (
  write: PermissionWrite,
  target: PermissionStackTarget,
): NewRule[] =>
  [
    ...write.tools.map((t) => ({
      name: `Permission ${t.tool}`,
      level: t.level,
      tools: [t.tool],
    })),
    ...(write.service === null
      ? []
      : [{ name: "Permission", level: write.service, tools: [] }]),
  ].map((row, i) => ({
    scope: "workspace",
    priority: i + 1,
    isDefault: false,
    source: "permission",
    name: row.name,
    identities: [{ type: "profile", id: target.profileId }],
    targets: [
      {
        kind: "connection",
        connectionId: target.connectionId,
        provider: target.provider,
        tools: row.tools,
      },
    ],
    action: row.level === "never" ? "block" : "allow",
    requireApproval: row.level === "ask",
    rateLimit: null,
    rateLimitWindow: null,
    conditions: null,
  }));
