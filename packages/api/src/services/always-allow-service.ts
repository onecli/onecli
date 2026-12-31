import { db } from "@onecli/db";
import { logger } from "../lib/logger";
import { reachesSomeone } from "../lib/always-allow";
import { roleAtLeast, roleOf } from "../providers/access-check";
import { getAppTool } from "./policy-translation/translate/app-catalog";
import { PERMISSION_SOURCE } from "./policy-service";
import { allowToolsOnVault, PERMISSIONS_CHANGED } from "./vault-tool-allow";
import { ServiceError } from "./errors";
import { assertHeldCallsStand } from "./held-call-standing";
import { VAULT_POLICY_TX_OPTIONS } from "./permission-service";
import {
  decideApprovalAtGateway,
  listPendingApprovalsAtGateway,
  type GatewayPendingApproval,
} from "./gateway-approvals";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "./audit-service";

/**
 * "Always allow" on a held approval: approve the card's requests AND flip the
 * permission that held them, so the next request of that kind goes through
 * without a card.
 *
 * The permission is an app service's catalog tool on the vault (the
 * service's "needs approval" row lists `update_record`): the gateway names
 * it on the pending row (`alwaysAllowTool`) when such a row held the
 * request and that tool is the only one describing it, and the click moves
 * that tool from "needs approval" to "allowed" on the session's vault, for
 * every agent session on it. That
 * is the same change the Manage permissions dialog makes, so the dialog
 * shows it (and undoes it), and nothing else in the service moves.
 *
 * A request no catalog tool describes (an "all other writes" catch-all,
 * a custom rule, the Default Rule, an org rule, a secret, one of several
 * GraphQL tools on one endpoint) has no permission to flip: Always allow is
 * not offered on its card, and the write path refuses it the same way.
 *
 * What reaches another person (a send, a reply, a share, an invite, see
 * `lib/always-allow.ts`) is never offered either, judged on the request AND
 * on the tool it would allow from then on: every instance deserves a look.
 */

const log = logger.child({ service: "always-allow" });

export const ALWAYS_ALLOW_MAX_IDS = 25;

const NOT_OFFERED =
  "Always allow isn't offered for this request. Allow it once instead.";
// A request the gateway could not keep cannot be allowed once either.
const NOT_OFFERED_COMMAND_ONLY =
  "Always allow isn't offered for this request. Approve the command, or deny it.";
const REACHES_SOMEONE =
  "Anything that reaches another person always asks. Allow it once instead.";

/** Whether this person may change a vault's permissions here: an admin or
 * the owner of the organization, as the access check says. */
const canAlwaysAllow = async (
  userId: string,
  organizationId: string,
): Promise<boolean> =>
  roleAtLeast(await roleOf(userId, organizationId), "admin");

type HeldRow = GatewayPendingApproval & {
  method: string;
  path: string;
  app: string;
  ruleId: string;
  session: { id: string };
  alwaysAllowTool: { serviceId: string; toolId: string };
};

/** A call the gateway could not keep (`commandOnly`) is never one:
 * nothing of it can be sent, and approving its command instead would let
 * through more than the one tool this answer names. */
const isFlippable = (r: GatewayPendingApproval): r is HeldRow =>
  !r.commandOnly &&
  !!r.method &&
  !!r.path &&
  !!r.app &&
  !!r.ruleId &&
  !!r.session?.id &&
  !!r.alwaysAllowTool?.serviceId &&
  !!r.alwaysAllowTool.toolId;

/** Whether allowing `toolId` from now on would let through requests that
 * reach someone: the tool's own endpoint and name, not just this request's
 * path (a request is one instance; the flip covers every future one). */
const toolReachesSomeone = (
  app: string,
  toolId: string,
  method: string,
): boolean => {
  const tool = getAppTool(app, toolId);
  return (
    !tool ||
    reachesSomeone({ method, path: tool.pathPattern, title: tool.name })
  );
};

export interface AlwaysAllowResult {
  decided: string[];
  alreadySettled: string[];
  /** Ids the gateway errored on: still pending. */
  failed: string[];
}

export const alwaysAllowApprovals = async (input: {
  workspaceId: string;
  organizationId: string;
  userId: string;
  userEmail: string;
  approvalIds: string[];
}): Promise<AlwaysAllowResult> => {
  const ids = [...new Set(input.approvalIds)];
  if (ids.length === 0 || ids.length > ALWAYS_ALLOW_MAX_IDS) {
    throw new ServiceError(
      "UNPROCESSABLE",
      `Pick 1 to ${ALWAYS_ALLOW_MAX_IDS} requests.`,
    );
  }
  if (!(await canAlwaysAllow(input.userId, input.organizationId))) {
    throw new ServiceError(
      "FORBIDDEN",
      "Only an admin can always allow a request. Allow it once instead.",
    );
  }

  // The first call to the gateway, before anything is changed: where the
  // gateway's door is not set up it refuses here, as unavailable.
  const actor = { workspaceId: input.workspaceId, userId: input.userId };
  const pending = await listPendingApprovalsAtGateway(actor);
  const byId = new Map(pending.map((p) => [p.id, p]));
  const held = ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [row] : [];
  });
  if (held.length === 0) {
    throw new ServiceError("NOT_FOUND", "None of these requests are pending.");
  }
  // Before any permission is changed: a call whose session is over, or
  // lost its service, is not answered at all.
  await assertHeldCallsStand(
    { organizationId: input.organizationId, vaultId: input.workspaceId },
    held,
  );
  const rows: HeldRow[] = [];
  for (const row of held) {
    if (!isFlippable(row)) {
      throw new ServiceError(
        "UNPROCESSABLE",
        row.commandOnly ? NOT_OFFERED_COMMAND_ONLY : NOT_OFFERED,
      );
    }
    if (
      reachesSomeone({
        method: row.method,
        path: row.path,
        title: row.summary?.action,
      }) ||
      toolReachesSomeone(row.app, row.alwaysAllowTool.toolId, row.method)
    ) {
      throw new ServiceError("UNPROCESSABLE", REACHES_SOMEONE);
    }
    rows.push(row);
  }

  // The gateway named a tool. Before flipping it, check the holder is
  // STILL that vault permission row in THIS vault, on the vault's access
  // profile and for this service, and still asks for that tool
  // (the permission may have changed since the hold). A logical id from
  // anywhere else resolves to nothing here.
  const holders = await db.policyRuleV2.findMany({
    where: {
      scope: "workspace",
      workspaceId: input.workspaceId,
      status: "draft",
      isDefault: false,
      source: PERMISSION_SOURCE,
      requireApproval: true,
      logicalId: { in: [...new Set(rows.map((r) => r.ruleId))] },
    },
    select: {
      logicalId: true,
      identities: { select: { profileId: true } },
      targets: { select: { appConnectionId: true, appTools: true } },
    },
  });
  const holderByLogicalId = new Map(holders.map((h) => [h.logicalId, h]));
  // The vault's access profile, and the held sessions that are on this
  // vault in this organization. A session from anywhere else, or a vault
  // with no access record, has nothing to flip. Both reads name the
  // organization. One test step holds the two together (the cross-tenant
  // case in always-allow-service.pg.test.ts). Neither can fail alone: a
  // link in this organization for another's vault is forbidden by
  // access_profile_vaults_vault_in_org_fkey, and a session here on
  // another's vault by agent_sessions_vault_in_org_fkey.
  const [link, onVault] = await Promise.all([
    db.accessProfileVault.findFirst({
      where: {
        vaultId: input.workspaceId,
        organizationId: input.organizationId,
        vault: { organizationId: input.organizationId },
      },
      select: { profileId: true },
    }),
    db.agentSession.findMany({
      where: {
        id: { in: [...new Set(rows.map((r) => r.session.id))] },
        organizationId: input.organizationId,
        vaultId: input.workspaceId,
      },
      select: { id: true },
    }),
  ]);
  const sessionsOnVault = new Set(onVault.map((s) => s.id));
  const flips = new Map<string, Set<string>>();
  for (const row of rows) {
    const holder = holderByLogicalId.get(row.ruleId);
    const target = holder?.targets[0];
    const stillAsks =
      holder !== undefined &&
      link !== null &&
      sessionsOnVault.has(row.session.id) &&
      holder.identities.some((i) => i.profileId === link.profileId) &&
      target?.appConnectionId === row.alwaysAllowTool.serviceId &&
      target.appTools.includes(row.alwaysAllowTool.toolId);
    if (!stillAsks) {
      throw new ServiceError("UNPROCESSABLE", PERMISSIONS_CHANGED);
    }
    const toolIds = flips.get(row.alwaysAllowTool.serviceId) ?? new Set();
    toolIds.add(row.alwaysAllowTool.toolId);
    flips.set(row.alwaysAllowTool.serviceId, toolIds);
  }

  const scope = {
    workspaceId: input.workspaceId,
    organizationId: input.organizationId,
  };
  // Every flip was checked above, before any is written, so a refusal
  // never leaves half a card's permissions changed. Each is the vault's
  // permission, for every agent session on it.
  for (const [serviceId, toolIds] of flips) {
    const flipped = [...toolIds];
    // Fail closed: the flip and its audit row commit together, so a row
    // that cannot be written leaves the permission as it was and throws
    // before any approve below. withAuditTx flushes the gateway's rule
    // cache after the commit: the flip must reach it before the session's
    // next request of this kind, which the approve below lets through and
    // which it will send next. The approve itself stays after the commit
    // (it reaches the gateway).
    await withAuditTx(
      (tx) => allowToolsOnVault(scope, serviceId, flipped, input.userId, tx),
      (r) => ({
        workspaceId: input.workspaceId,
        userId: input.userId,
        userEmail: input.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.POLICY,
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId,
          alwaysAllow: flipped.join(","),
          approvalIds: ids.join(","),
          changed: r.changed,
        },
      }),
      VAULT_POLICY_TX_OPTIONS,
    );
  }

  const decided: string[] = [];
  const alreadySettled: string[] = ids.filter(
    (id) => !rows.some((r) => r.id === id),
  );
  const failed: string[] = [];
  await Promise.all(
    rows.map(async (row) => {
      try {
        const r = await decideApprovalAtGateway({
          ...actor,
          approvalId: row.id,
          decision: "approve",
        });
        if (r.outcome === "decided") decided.push(row.id);
        else if (r.outcome === "unauthorized") failed.push(row.id);
        else alreadySettled.push(row.id);
      } catch (err) {
        log.warn(
          { approvalId: row.id, err: String(err) },
          "always allow: approve failed; the permission is flipped, the row stays pending",
        );
        failed.push(row.id);
      }
    }),
  );
  return { decided, alreadySettled, failed };
};
