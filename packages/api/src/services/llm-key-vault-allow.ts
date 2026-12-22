import { db } from "@onecli/db";
import { logger } from "../lib/logger";
import { isLlmProviderId } from "../llm/registry";
import {
  writeAuditRowOrThrow,
  writeSystemAuditRowOrThrow,
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
} from "./audit-service";
import { resolveVaultLlmCredential } from "./llm-credential-service";
import {
  PERMISSION_SOURCE,
  lockScope,
  publishDraftInTx,
} from "./policy-service";
import type { PolicyScopeBase } from "./policy-service";
import { writeServicePermissionsInTx } from "./permission-service";
import type { VaultScope } from "./tenant-scope";

/**
 * "The vault's agent sessions can actually run": a vault's first LLM key is
 * allowed on the vault when it is added.
 *
 * Every service is rule-selected and fails closed: with no permission set,
 * the gateway hands a key to no session. That is the right default for
 * arbitrary credentials and the wrong one for the single credential an
 * agent runs on. Without this, the first LLM key added to a vault through
 * `/v1` would be usable by no session there until someone allowed it by
 * hand.
 *
 * A permission is the vault's: one write allows the key for every agent
 * session on it that was given the key. Which sessions were given it is the
 * session's own list, and nothing here changes one.
 *
 * Two laws hold:
 *  - **Typed LLM keys only.** App services and custom keys are never
 *    allowed automatically.
 *  - **Widen only into emptiness.** A vault that already reaches an LLM key
 *    is left alone: a second key would re-point its sessions' provider. A
 *    level someone set on this key (never, ask, or switched off) is never
 *    written over.
 *
 * Best-effort by contract: creating a key must never fail because this
 * did. Callers get back what actually happened.
 */

const log = logger.child({ component: "llm-key-vault-allow" });

/** This rule's name on a row it writes with no person behind it. */
export const LLM_KEY_ALLOW_ACTOR = "llm-key-vault-allow";

/**
 * The scope from the vault ALONE: the organization is read from the vault's
 * row, so a caller cannot pass an organization that disagrees with the
 * vault. null: the vault is gone, allow nothing.
 */
export const vaultScopeOf = async (
  workspaceId: string,
): Promise<VaultScope | null> => {
  const workspace = await db.workspace.findUnique({
    where: { id: workspaceId },
    select: { organizationId: true },
  });
  return workspace
    ? { workspaceId, organizationId: workspace.organizationId }
    : null;
};

/**
 * Allows a new LLM key on its vault, when the vault reaches no LLM key now
 * and nobody has set a permission on this one. The question "does the vault
 * reach a key" is asked with the gateway's own predicate
 * (`resolveVaultLlmCredential`), never a second opinion, and it is asked
 * under the vault's lock: two keys added at once take turns, and the second
 * finds the first.
 *
 * Only the vault's own key: an organization's key is in no vault. Never
 * throws: a failure is logged and answers false.
 */
export const allowLlmKeyOnKeylessVault = async (
  workspaceId: string,
  secretId: string,
  userId: string | null,
): Promise<{ allowed: boolean }> => {
  try {
    const scope = await vaultScopeOf(workspaceId);
    if (!scope) return { allowed: false };
    const secret = await db.secret.findFirst({
      where: {
        deletedAt: null,
        id: secretId,
        workspaceId: scope.workspaceId,
        scope: "workspace",
      },
      select: { id: true, type: true },
    });
    if (!secret || !isLlmProviderId(secret.type)) return { allowed: false };
    // A first look with no lock, so a vault that has a key takes none. It
    // decides nothing: the answer that counts is asked under the lock.
    if (
      await resolveVaultLlmCredential(scope.workspaceId, scope.organizationId)
    ) {
      return { allowed: false };
    }
    const base: PolicyScopeBase = {
      scope: "workspace",
      workspaceId: scope.workspaceId,
    };
    // The actor of the audit row. With no user the row is the system's
    // (see below): nothing that changes a vault's permission goes
    // unrecorded.
    const actor = userId
      ? await db.user.findUnique({
          where: { id: userId },
          select: { id: true, email: true },
        })
      : null;
    const allowed = await db.$transaction(async (tx) => {
      await lockScope(tx, base);
      // Asked again now that the lock is held. Another key added at the
      // same moment held this lock until its permission was committed, so
      // this read finds it. The predicate reads committed rows on its own
      // connection, which is what the gateway will read.
      if (
        await resolveVaultLlmCredential(scope.workspaceId, scope.organizationId)
      ) {
        return false;
      }
      // Any rule counts, switched off too: it is someone's choice.
      const set = await tx.policyRuleV2.count({
        where: {
          ...base,
          status: "draft",
          source: PERMISSION_SOURCE,
          targets: { some: { secretId: secret.id } },
        },
      });
      if (set > 0) return false;
      await writeServicePermissionsInTx(
        tx,
        scope.organizationId,
        scope.workspaceId,
        { table: "secret", id: secret.id },
        { service: "allow", tools: [] },
        userId,
      );
      await publishDraftInTx(tx, base, userId);
      // The permission and its audit row commit together: a row that
      // cannot be written leaves the key not allowed (and answers false).
      const row = {
        status: AUDIT_STATUS.SUCCESS,
        workspaceId: scope.workspaceId,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.POLICY,
        source: AUDIT_SOURCE.API,
        // Ids and names only: never a credential value.
        metadata: { secretId: secret.id, auto: LLM_KEY_ALLOW_ACTOR },
      };
      if (actor) {
        await writeAuditRowOrThrow(tx, {
          ...row,
          userId: actor.id,
          userEmail: actor.email,
        });
      } else {
        // A system row (`actorKind: "system"`): nobody acted, so it names
        // no person.
        await writeSystemAuditRowOrThrow(
          tx,
          { ...row, organizationId: scope.organizationId },
          LLM_KEY_ALLOW_ACTOR,
        );
      }
      return true;
    });
    return { allowed };
  } catch (err) {
    log.warn(
      { err, workspaceId, secretId },
      "allowing a new LLM key on its vault failed",
    );
    return { allowed: false };
  }
};
