import type { Prisma } from "@onecli/db";
import { getRuleActionGate } from "../providers";
import { getServiceLinkHooks } from "../providers/hooks/service-link-hooks";
import { inTx } from "./audit-service";
import { ServiceError } from "./errors";
import {
  assertPermissionWrite,
  deleteServicePermissionsInTx,
  loadVaultPermissionRules,
  servicePermissionsFrom,
  toolsWithOwnRow,
  writeServicePermissionsInTx,
} from "./permission-service";
import type {
  PermissionLevel,
  PermissionRuleRow,
  PermissionService,
  PermissionWrite,
  ServicePermissions,
} from "./permission-service";
import { gatedActions, lockScope, publishDraftInTx } from "./policy-service";
import type { PolicyScopeBase } from "./policy-service";
import type { VaultScope } from "./tenant-scope";

/**
 * "Always allow" as a change to a vault's permissions: some tools of one
 * app service move to allow on the vault, for every agent session on it,
 * and nothing else of the service's permissions moves. It is the change
 * the Manage permissions dialog makes, so the dialog shows it and undoes
 * it.
 */

type Tx = Prisma.TransactionClient;

const NOT_IN_VAULT = "Not in this vault.";

/** The refusal when the permissions moved under a held request. */
export const PERMISSIONS_CHANGED =
  "This vault's permissions changed since the request was held. Allow it once instead.";

const base = (scope: VaultScope): PolicyScopeBase => ({
  scope: "workspace",
  workspaceId: scope.workspaceId,
});

/**
 * The app service, when it is the vault's own or one of the organization's
 * that the build says is shared with this vault. Anything else is 404 with
 * one body, so a service that is not shared reads as one that does not
 * exist.
 */
const requireVaultAppService = async (
  scope: VaultScope,
  serviceId: string,
  client: Tx,
): Promise<PermissionService> => {
  const connection = await client.appConnection.findFirst({
    where: {
      deletedAt: null,
      id: serviceId,
      OR: [
        {
          workspaceId: scope.workspaceId,
          scope: "workspace",
          // A vault's own app carries no organization: its vault does.
          workspace: { organizationId: scope.organizationId },
        },
        { organizationId: scope.organizationId, scope: "organization" },
      ],
    },
    select: { id: true, provider: true, scope: true },
  });
  if (!connection) throw new ServiceError("NOT_FOUND", NOT_IN_VAULT);
  if (connection.scope !== "workspace") {
    const linked = await getServiceLinkHooks().linkedServiceIds(client, {
      organizationId: scope.organizationId,
      vaultId: scope.workspaceId,
      table: "connection",
      ids: [connection.id],
    });
    if (!linked.includes(connection.id)) {
      throw new ServiceError("NOT_FOUND", NOT_IN_VAULT);
    }
  }
  return {
    table: "connection",
    id: connection.id,
    provider: connection.provider,
  };
};

/**
 * The stored form of what a service's permissions read as: the base, and a
 * row for each tool whose level differs from it.
 */
const writeOf = (permissions: ServicePermissions): PermissionWrite => ({
  service: permissions.service,
  tools: permissions.tools.flatMap((t) =>
    t.level !== null && t.level !== permissions.service
      ? [{ tool: t.tool, level: t.level }]
      : [],
  ),
});

/**
 * What a write would read back as, through the reader the gateway mirrors.
 * The check for "nothing to change" compares these, never the raw rows.
 */
const readingOf = (
  service: PermissionService,
  write: PermissionWrite,
): ServicePermissions => {
  const row = (level: PermissionLevel, tools: string[]): PermissionRuleRow => ({
    action: level === "never" ? "block" : "allow",
    requireApproval: level === "ask",
    targets: [
      {
        kind: "connection",
        secretId: null,
        appConnectionId: service.id,
        appTools: tools,
      },
    ],
  });
  return servicePermissionsFrom(service, [
    ...write.tools.map((t) => row(t.level, [t.tool])),
    ...(write.service === null ? [] : [row(write.service, [])]),
  ]);
};

const sameReading = (a: ServicePermissions, b: ServicePermissions): boolean =>
  a.service === b.service &&
  a.tools.length === b.tools.length &&
  a.tools.every(
    (t, i) => t.tool === b.tools[i]?.tool && t.level === b.tools[i]?.level,
  );

/**
 * Moves `toolIds` of one app service to allow on the vault. Callers have
 * checked the held request against the rule that held it. `changed` is
 * false when the permissions already read that way: nothing is written.
 *
 * The vault's lock is taken FIRST and the permissions are read under it.
 * The write replaces every permission row of the service, so it must be
 * worked out from what is stored when it lands: read before the lock, a
 * level someone set in between (a Never on another tool) would be written
 * over with the old one.
 */
export const allowToolsOnVault = (
  scope: VaultScope,
  serviceId: string,
  toolIds: string[],
  userId: string | null,
  outer?: Tx,
): Promise<{ changed: boolean }> =>
  inTx(outer, async (tx) => {
    await lockScope(tx, base(scope));
    // A service moved out of the vault is refused here. A vault with no
    // access record is refused by the write below.
    const service = await requireVaultAppService(scope, serviceId, tx);
    const rules = await loadVaultPermissionRules(
      scope.organizationId,
      scope.workspaceId,
      tx,
    );
    const permissions = servicePermissionsFrom(service, rules);
    const current = writeOf(permissions);
    const flip = new Set(toolIds);
    // The caller saw each tool asking, before this lock. One that reads
    // never now was set so since: the click does not write over it.
    if (
      permissions.tools.some((t) => flip.has(t.tool) && t.level === "never")
    ) {
      throw new ServiceError("UNPROCESSABLE", PERMISSIONS_CHANGED);
    }
    // A tool with an "ask" row of its own keeps it, even where the service
    // needs approval too. `writeOf` leaves such a row out, as it reads the
    // same, but an approval card names a tool only when the rule that held
    // the request lists it: without these rows the first click would take
    // "Always allow" off every other tool's card. Only rows that exist are
    // kept. None is added.
    const named = toolsWithOwnRow(service, rules);
    const stillAsk =
      current.service === "ask"
        ? permissions.tools.flatMap((t) =>
            t.level === "ask" && named.has(t.tool) && !flip.has(t.tool)
              ? [{ tool: t.tool, level: "ask" as const }]
              : [],
          )
        : [];
    const write: PermissionWrite = {
      service: current.service,
      tools: [
        ...current.tools.filter((t) => !flip.has(t.tool)),
        ...stillAsk,
        ...(current.service === "allow"
          ? []
          : toolIds.map((tool) => ({ tool, level: "allow" as const }))),
      ],
    };
    assertPermissionWrite(service, write);
    if (sameReading(permissions, readingOf(service, write))) {
      return { changed: false };
    }
    if (write.service === "ask" || write.tools.some((t) => t.level === "ask")) {
      await getRuleActionGate().assertAllowed(
        base(scope),
        gatedActions({ requireApproval: true }),
      );
    }
    await deleteServicePermissionsInTx(tx, scope.workspaceId, service);
    await writeServicePermissionsInTx(
      tx,
      scope.organizationId,
      scope.workspaceId,
      service,
      write,
      userId,
    );
    await publishDraftInTx(tx, base(scope), userId);
    return { changed: true };
  });
