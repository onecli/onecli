import { Prisma } from "@onecli/db";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  writeServiceAuditRowOrThrow,
} from "../audit-service";

/**
 * The move's one audit row per organization, written in the
 * organization's transaction so a rolled-back
 * organization has none.
 *
 * `actorKind: 'service'` and `serviceActor: 'vault-move'`: the move acts on
 * its own authority. The user columns carry the organization's earliest
 * owner only because the column is required (the `AuditLog` comment), and
 * no reader may present that owner as having acted.
 *
 * The owner is read and checked in the same transaction: a member of this
 * organization, an owner, not suspended. With none, the helper
 * throws and the organization rolls back and is printed as skipped.
 *
 * The row goes through the ownership-checked insert,
 * so the check also runs in the database: a refused row throws and the
 * organization rolls back.
 */

export const MOVE_SERVICE_ACTOR = "vault-move";

export class NoOwnerError extends Error {
  constructor(readonly organizationId: string) {
    super("no active owner");
  }
}

export interface MoveAuditCounts {
  workspacesMoved: number;
  /** Workspaces whose agents differ, kept as one vault with the merge
   * of their grants. Also counted in `workspacesMoved`. */
  workspacesMerged: number;
  /** Permission rows a merge made ask, in a merged workspace or a vault
   * whose old agents were attached. */
  permissionsMadeAsk: number;
  vaultsKept: number;
  vaultsMade: number;
  /** Secrets and connections that changed vault with their one group. */
  itemsMoved: number;
  /** Rules other than grants copied into a new vault. */
  rulesCopied: number;
  agentsMoved: number;
  /** Agents with no profile row in a vault, given the vault's profile. */
  agentsAttached: number;
  permissionsWritten: number;
  grantsDisabled: number;
  /** Rules other than grants whose agent identities became the vault's. */
  rulesRewritten: number;
  /** Rows that give a person or a group a workspace, copied to a new
   * vault. */
  sharingRowsCopied: number;
  /** Rows written that give a vault one of the organization's items. */
  itemLinksWritten: number;
  /** A workspace's items that became the organization's. */
  itemsMadeOrganizations: number;
}

export const writeMoveAuditRow = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  runId: string,
  counts: MoveAuditCounts,
): Promise<void> => {
  const owner = await tx.organizationMember.findFirst({
    where: { organizationId, role: "owner", status: { not: "suspended" } },
    orderBy: [{ createdAt: "asc" }, { userId: "asc" }],
    select: { userId: true, userEmail: true },
  });
  if (!owner) throw new NoOwnerError(organizationId);
  // Ids and counts only, never a name or a value.
  const metadata: Prisma.InputJsonObject = { runId, ...counts };
  await writeServiceAuditRowOrThrow(
    tx,
    {
      organizationId,
      userId: owner.userId,
      userEmail: owner.userEmail,
      action: AUDIT_ACTIONS.UPDATE,
      service: AUDIT_SERVICES.WORKSPACE,
      status: AUDIT_STATUS.SUCCESS,
      source: AUDIT_SOURCE.APP,
      metadata,
    },
    MOVE_SERVICE_ACTOR,
  );
};
