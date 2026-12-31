import { permissionRowsOf } from "../services/permission-service";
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
 * evaluator reads them, with no database: the rows of `permissionRowsOf`, in
 * its order. For tests that prove a catalog fact through the real evaluator.
 */
export const permissionStack = (
  write: PermissionWrite,
  target: PermissionStackTarget,
): NewRule[] =>
  permissionRowsOf(
    {
      table: "connection",
      id: target.connectionId,
      provider: target.provider,
    },
    write,
  ).map((row, i) => ({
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
        ...(row.method === null ? {} : { method: row.method }),
      },
    ],
    action: row.level === "never" ? "block" : "allow",
    requireApproval: row.level === "ask",
    rateLimit: null,
    rateLimitWindow: null,
    conditions: null,
  }));
