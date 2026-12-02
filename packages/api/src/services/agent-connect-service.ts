import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { parseCredential, verifyCredential } from "../lib/credentials";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { getResourceHooks } from "../providers";
import { canUseVault } from "../providers/access-check";
import {
  CONNECT_SERVICE_ACTOR,
  assertAgentExpiry,
  assertAgentNameFreeInTx,
  auditMemberFor,
  connectAgent,
  connectAgentInTx,
} from "./agent-credential-service";
import type {
  ConnectAgentInput,
  ConnectedAgent,
} from "./agent-credential-service";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  writeAuditRowOrThrow,
  writeServiceAuditRowOrThrow,
} from "./audit-service";
import { ServiceError } from "./errors";
import {
  dropPrincipalFromPolicyInTx,
  lockScope,
  organizationRulesNameAgent,
} from "./policy-service";
import { assertVaultAccess, getVaultAgent } from "./vault-service";
import type { VaultAgentView, VaultCaller } from "./vault-service";

/**
 * What a person does to an agent that is already connected: rename it, or
 * disconnect it. Both answer as the read of one agent does: `NOT_FOUND` for
 * an agent that is not in the caller's organization, `FORBIDDEN` for one on
 * a vault the caller cannot use.
 *
 * Each change and its audit row are one transaction: neither exists
 * without the other.
 */

/** The person making the change, as its audit row names them. */
export type AgentChanger = VaultCaller & { userEmail: string };

/** An agent that was disconnected. Ids and a name: never a credential. */
export interface DisconnectedAgent {
  id: string;
  name: string;
  vaultId: string;
  /**
   * A rule of the organization named only this agent, and went with it.
   * Every vault of the organization read that rule, so the caller flushes
   * the organization too.
   */
  organizationRuleWent: boolean;
}

const agentNotFound = () => new ServiceError("NOT_FOUND", "Agent not found.");

/**
 * The agent's vault, when the caller may change the agent. The read is
 * fenced by the caller's organization in the query itself.
 */
const changeableAgentVault = async (
  caller: VaultCaller,
  agentId: string,
): Promise<string> => {
  const row = await db.agent.findFirst({
    where: {
      id: agentId,
      workspace: { organizationId: caller.organizationId },
    },
    select: { workspaceId: true },
  });
  if (!row) throw agentNotFound();
  await assertVaultAccess(caller, row.workspaceId);
  return row.workspaceId;
};

/**
 * Disconnects an agent inside the caller's transaction: its rows in the
 * policy, its credential, its link to the vault's access record and the
 * agent itself. `null` when no such agent is on a vault of this
 * organization, so the caller decides what that means.
 *
 * `expectedVaultId` is the vault the caller was checked for. An agent that
 * is on another vault by now is left alone, and the answer is `null`: a
 * check made for one vault never reaches an agent on another.
 *
 * The gateway is not told here. The caller flushes after its transaction
 * commits, with `signalDisconnect`.
 *
 * Locks: this takes the organization's policy lock when a rule of the
 * organization names the agent, then the vault's. No transaction may wait
 * for an organization's lock while it holds a vault's, so a caller takes
 * no policy lock before this step.
 */
export const disconnectAgentInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  agentId: string,
  expectedVaultId?: string,
): Promise<DisconnectedAgent | null> => {
  const agent = await tx.agent.findFirst({
    where: { id: agentId, workspace: { organizationId } },
    select: { id: true, name: true, workspaceId: true },
  });
  if (!agent) return null;
  // Moved to another vault since the caller's check.
  if (expectedVaultId !== undefined && agent.workspaceId !== expectedVaultId) {
    return null;
  }
  const vaultId = agent.workspaceId;
  // The organization's policy lock first, and only when one of its rules
  // names this agent: that rule may go below. Before the vault's, as every
  // other delete of an agent takes them.
  if (await organizationRulesNameAgent(tx, organizationId, agentId)) {
    await lockScope(tx, { scope: "organization", organizationId });
  }
  // The vault's policy lock before the agent's row: every permission write
  // takes them in that order, so the other order could deadlock with one.
  await lockScope(tx, { scope: "workspace", workspaceId: vaultId });
  const held = await tx.$queryRaw<
    { id: string }[]
  >`SELECT id FROM agents WHERE id = ${agentId} AND vault_id = ${vaultId} FOR UPDATE`;
  // Gone, or moved, since the read above: another call got there first.
  if (held.length === 0) return null;
  // A rule that named only this agent goes with it. Left behind, it would
  // lose its one identity and apply to everyone.
  const changed = await dropPrincipalFromPolicyInTx(tx, {
    kind: "agent",
    id: agentId,
    workspaceId: vaultId,
    organizationId,
  });
  // The credential and the link to the access record go with the row.
  await tx.agent.delete({ where: { id: agentId } });
  return {
    id: agent.id,
    name: agent.name,
    vaultId,
    organizationRuleWent: changed.length > 0,
  };
};

/**
 * Tells the gateway an agent of this vault changed, so it drops what it
 * cached for the vault's agents. Resolves when the flush settled and never
 * rejects: a signal that is lost leaves the gateway's own cache time as
 * the limit.
 */
export const signalAgentChange = (vaultId: string): Promise<void> =>
  flushGatewayCache({ workspaceId: vaultId });

/**
 * Tells the gateway an agent was disconnected: its vault, and the whole
 * organization when a rule of the organization went with the agent. Run
 * after the transaction committed. Never rejects.
 */
export const signalDisconnect = async (
  organizationId: string,
  gone: DisconnectedAgent,
): Promise<void> => {
  await signalAgentChange(gone.vaultId);
  if (gone.organizationRuleWent) {
    await flushGatewayCache({ organizationId });
  }
};

/**
 * Disconnects an agent the caller may change. The agent leaves the vault's
 * list and its name is free again. Its credential stops working: the
 * gateway is told once the change is committed.
 */
export const disconnectAgent = async (
  caller: AgentChanger,
  agentId: string,
): Promise<DisconnectedAgent> => {
  // The vault the caller was checked for. The step below acts on no other.
  const vaultId = await changeableAgentVault(caller, agentId);
  const gone = await db.$transaction(async (tx) => {
    const agent = await disconnectAgentInTx(
      tx,
      caller.organizationId,
      agentId,
      vaultId,
    );
    if (!agent) throw agentNotFound();
    await writeAuditRowOrThrow(tx, {
      organizationId: caller.organizationId,
      workspaceId: agent.vaultId,
      userId: caller.userId,
      userEmail: caller.userEmail,
      action: AUDIT_ACTIONS.DELETE,
      service: AUDIT_SERVICES.AGENT,
      status: AUDIT_STATUS.SUCCESS,
      source: AUDIT_SOURCE.API,
      // Ids and a name only: never a credential.
      metadata: { agentId: agent.id, name: agent.name, vaultId: agent.vaultId },
    });
    return agent;
  });
  await signalDisconnect(caller.organizationId, gone);
  return gone;
};

/**
 * Renames an agent the caller may change, under the create's name rule: a
 * name a live agent on the vault holds is refused. The agent's own name is
 * not a change, and writes nothing. The gateway does nothing with a name,
 * so it is not told.
 */
export const renameAgent = async (
  caller: AgentChanger,
  agentId: string,
  name: string,
  now: Date = new Date(),
): Promise<VaultAgentView> => {
  const vaultId = await changeableAgentVault(caller, agentId);
  await db.$transaction(async (tx) => {
    const current = await tx.agent.findFirst({
      where: {
        id: agentId,
        workspaceId: vaultId,
        workspace: { organizationId: caller.organizationId },
      },
      select: { name: true },
    });
    if (!current) throw agentNotFound();
    if (current.name === name) return;
    await assertAgentNameFreeInTx(
      tx,
      caller.organizationId,
      vaultId,
      name,
      now,
    );
    const { count } = await tx.agent.updateMany({
      where: {
        id: agentId,
        workspaceId: vaultId,
        workspace: { organizationId: caller.organizationId },
      },
      data: { name },
    });
    if (count === 0) throw agentNotFound();
    await writeAuditRowOrThrow(tx, {
      organizationId: caller.organizationId,
      workspaceId: vaultId,
      userId: caller.userId,
      userEmail: caller.userEmail,
      action: AUDIT_ACTIONS.UPDATE,
      service: AUDIT_SERVICES.AGENT,
      status: AUDIT_STATUS.SUCCESS,
      source: AUDIT_SOURCE.API,
      metadata: { agentId, name, previousName: current.name, vaultId },
    });
  });
  return getVaultAgent(caller, agentId);
};

// ── Connecting from a place that may already hold a credential ───────────

/** The agent a presented credential belongs to, and where it is. */
export interface HeldAgent {
  id: string;
  name: string;
  vaultId: string;
  /** null: the vault has no name. */
  vaultName: string | null;
  runtime: string | null;
  provider: string | null;
  kind: string | null;
  createdAt: Date;
  expiresAt: Date | null;
}

/**
 * The agent a presented credential belongs to, when the credential still
 * works and the agent is in this organization. `null` for everything else,
 * with no difference between them: not an agent's credential, unknown,
 * wrong secret, expired, stopped, or another organization's. So a caller
 * learns nothing about a credential of another organization.
 */
export const findHeldAgent = async (
  organizationId: string,
  credential: string,
  now: Date = new Date(),
): Promise<HeldAgent | null> => {
  const parsed = parseCredential(credential);
  if (!parsed || parsed.kind !== "agent") return null;
  const row = await db.agentCredential.findFirst({
    where: {
      tokenId: parsed.tokenId,
      // The fence: another organization's credential is not found at all.
      organizationId,
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      agent: { workspace: { organizationId } },
    },
    select: {
      secretHash: true,
      expiresAt: true,
      agent: {
        select: {
          id: true,
          name: true,
          runtime: true,
          provider: true,
          kind: true,
          createdAt: true,
          workspaceId: true,
          workspace: { select: { name: true } },
        },
      },
    },
  });
  if (!row || !verifyCredential(credential, row.secretHash)) return null;
  return {
    id: row.agent.id,
    name: row.agent.name,
    vaultId: row.agent.workspaceId,
    vaultName: row.agent.workspace.name,
    runtime: row.agent.runtime,
    provider: row.agent.provider,
    kind: row.agent.kind,
    createdAt: row.agent.createdAt,
    expiresAt: row.expiresAt,
  };
};

export interface ConnectFromInput {
  input: ConnectAgentInput;
  /** The credential the caller's place already holds, if it sent one. */
  heldCredential?: string;
  /** Disconnect an agent held on another vault, and connect a new one. */
  replace: boolean;
  /** The person calling, when a person is. Unset with a connect token. */
  person?: VaultCaller;
}

export type ConnectFromResult =
  /** A new agent. `credential` is the only copy of its token. */
  | { kind: "created"; agent: ConnectedAgent; replaced: HeldAgent | null }
  /** The held credential's agent is on this vault already. Nothing made. */
  | { kind: "kept"; agent: HeldAgent }
  /**
   * The held credential's agent is on another vault and no replace was
   * asked. `vaultName` is null when the caller may not learn it.
   */
  | { kind: "other_vault"; vaultName: string | null }
  /** The connect token stopped between its check and the create. */
  | { kind: "token_stopped" };

/**
 * Whether the caller may be told the name of the vault a held agent is on:
 * only when the person behind the call can use that vault. For a connect
 * token that person is its maker, while still a member.
 */
const mayNameVault = async (
  request: ConnectFromInput,
  vaultId: string,
): Promise<boolean> => {
  const { creator, organizationId } = request.input;
  if (request.person) {
    try {
      await assertVaultAccess(request.person, vaultId);
      return true;
    } catch (err) {
      if (err instanceof ServiceError) return false;
      throw err;
    }
  }
  if (creator.kind !== "connect" || !creator.token.createdByUserId) {
    return false;
  }
  const userId = creator.token.createdByUserId;
  const member = await db.organizationMember.count({
    where: { organizationId, userId, status: { not: "suspended" } },
  });
  if (member === 0) return false;
  return canUseVault(userId, { id: vaultId, organizationId });
};

/** Thrown inside the replace to undo the disconnect with the create. */
class TokenStopped extends Error {}

/**
 * The replace: the held agent is disconnected and a new one is made on the
 * new vault, in one transaction. Both or neither. One audit row for each.
 * `held` is what the credential named when it was read: when that agent is
 * gone by now, the replace is refused and nothing is made. Exported for
 * its own test of that case.
 */
export const replaceHeldAgent = async (
  request: ConnectFromInput,
  held: HeldAgent,
  now: Date,
): Promise<ConnectFromResult> => {
  const { input } = request;
  const { organizationId, vaultId, creator } = input;
  if (input.expiresAt) assertAgentExpiry(input.expiresAt, now);
  // The build's own limit on agents, as on a plain connect.
  await getResourceHooks().beforeCreateAgent(organizationId, vaultId);

  let done: {
    agent: ConnectedAgent;
    replaced: HeldAgent;
    gone: DisconnectedAgent;
  };
  try {
    done = await db.$transaction(async (tx) => {
      // Only on the vault the credential named when it was read: the audit
      // row and the flush below are for that vault and no other. First in
      // the transaction: the step takes its policy locks in its own order.
      const gone = await disconnectAgentInTx(
        tx,
        organizationId,
        held.id,
        held.vaultId,
      );
      // Another call disconnected or moved it since the credential was
      // read. Two replaces of one credential must not make two agents: this
      // one is refused, and nothing is made.
      if (!gone) {
        throw new ServiceError(
          "CONFLICT",
          "This agent was just changed by another call. Nothing was changed here.",
        );
      }
      const row = {
        organizationId,
        workspaceId: gone.vaultId,
        action: AUDIT_ACTIONS.DELETE,
        service: AUDIT_SERVICES.AGENT,
        status: AUDIT_STATUS.SUCCESS,
        source: AUDIT_SOURCE.API,
        // Ids and names only: never a credential.
        metadata: {
          agentId: gone.id,
          name: gone.name,
          vaultId: gone.vaultId,
          replacedOnVaultId: vaultId,
          via: creator.kind,
        },
      };
      if (creator.kind === "connect") {
        const member = await auditMemberFor(tx, creator.token);
        await writeServiceAuditRowOrThrow(
          tx,
          { ...row, ...member },
          CONNECT_SERVICE_ACTOR,
        );
      } else {
        await writeAuditRowOrThrow(tx, {
          ...row,
          userId: creator.userId,
          userEmail: creator.userEmail,
        });
      }
      const made = await connectAgentInTx(tx, input, now);
      if (!made.ok) throw new TokenStopped();
      return { agent: made.agent, replaced: held, gone };
    });
  } catch (err) {
    if (err instanceof TokenStopped) return { kind: "token_stopped" };
    throw err;
  }
  await signalDisconnect(organizationId, done.gone);
  return { kind: "created", agent: done.agent, replaced: done.replaced };
};

/**
 * Connects an agent from a place that may already hold a credential. One
 * place holds one agent, on one vault:
 *
 * - no credential, or one that names no live agent of this organization:
 *   a new agent;
 * - a credential of an agent on this vault: that agent, and nothing made;
 * - a credential of an agent on another vault: refused, unless `replace`
 *   is set. Then that agent is disconnected and a new one is made here.
 *
 * The credential is the only thing the server knows the place by, so it
 * decides all of this, whoever calls.
 */
export const connectAgentFrom = async (
  request: ConnectFromInput,
  now: Date = new Date(),
): Promise<ConnectFromResult> => {
  const { input, heldCredential } = request;
  const held =
    heldCredential === undefined
      ? null
      : await findHeldAgent(input.organizationId, heldCredential, now);
  if (!held) {
    const made = await connectAgent(input, now);
    return made.ok
      ? { kind: "created", agent: made.agent, replaced: null }
      : { kind: "token_stopped" };
  }
  if (held.vaultId === input.vaultId) return { kind: "kept", agent: held };
  if (!request.replace) {
    return {
      kind: "other_vault",
      vaultName: (await mayNameVault(request, held.vaultId))
        ? held.vaultName
        : null,
    };
  }
  return replaceHeldAgent(request, held, now);
};
