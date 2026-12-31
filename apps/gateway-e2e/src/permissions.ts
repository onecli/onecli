import type { Cx } from "./scenario.js";

/** The service a permission is written for, as the API's service names it. */
export type PermittedService =
  | { readonly table: "secret"; readonly id: string }
  | {
      readonly table: "connection";
      readonly id: string;
      readonly provider: string;
    };

export type Level = "allow" | "ask" | "never";

/**
 * A service's own level, and any tool whose level differs from it. An app
 * also has a level for a request that is none of its tools, one for reads
 * (`GET`, `HEAD`) and one for every other method. Left out, each is
 * `service`.
 */
export interface Permissions {
  readonly service: Level | null;
  readonly otherReads?: Level;
  readonly otherWrites?: Level;
  readonly tools: ReadonlyArray<{ tool: string; level: Level }>;
}

/**
 * Save one service's permissions on a vault and publish them, through the
 * API's own permission service: the rows the gateway reads are the rows the
 * product writes. Replaces what the service had there. `useApiServices`
 * must have run first, and the caller flushes the vault's cache after.
 * Written by the scenario's starter, the one person every world has.
 */
export const savePermissions = async (
  cx: Cx,
  vaultId: string,
  service: PermittedService,
  write: Permissions,
): Promise<void> => {
  const permissions = await import("@onecli/api/services/permission-service");
  const policy = await import("@onecli/api/services/policy-service");
  const scope = { scope: "workspace" as const, workspaceId: vaultId };
  await cx.db.prisma.$transaction(async (tx) => {
    await policy.lockScope(tx, scope);
    await permissions.deleteServicePermissionsInTx(tx, vaultId, service);
    await permissions.writeServicePermissionsInTx(
      tx,
      cx.ids.org,
      vaultId,
      service,
      {
        service: write.service,
        ...(write.otherReads === undefined
          ? {}
          : { otherReads: write.otherReads }),
        ...(write.otherWrites === undefined
          ? {}
          : { otherWrites: write.otherWrites }),
        tools: [...write.tools],
      },
      cx.ids.starter,
    );
    await policy.publishDraftInTx(tx, scope, cx.ids.starter);
  });
};

/** A key at "allow" on a vault: the level a new key gets. */
export const allowSecret = (
  cx: Cx,
  vaultId: string,
  secretId: string,
): Promise<void> =>
  savePermissions(
    cx,
    vaultId,
    { table: "secret", id: secretId },
    { service: "allow", tools: [] },
  );
