import { db } from "@onecli/db";
import { ServiceError } from "./errors";
import { agentImageUrlOrNull } from "./agent-image-service";
import {
  dropPrincipalFromPolicyInTx,
  lockScope,
  organizationRulesNameAgent,
} from "./policy-service";
import { flushGatewayCache } from "../lib/gateway-invalidate";

/** Lookback for `recentRequestAt`: bounded so the RequestLog probe rides the
 * (vault_id, created_at) index — unbounded, a zero-request agent would walk
 * the workspace's whole log history, and the Install page polls this read while
 * waiting for the agent's first request. */
export const RECENT_REQUEST_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const getAgentDetail = async (workspaceId: string, agentId: string) => {
  const agent = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: {
      id: true,
      name: true,
      identifier: true,
      imageKey: true,
      createdAt: true,
    },
  });
  if (!agent) throw new ServiceError("NOT_FOUND", "Agent not found");

  const recent = await db.requestLog.findFirst({
    where: {
      workspaceId,
      agentId,
      createdAt: { gte: new Date(Date.now() - RECENT_REQUEST_WINDOW_MS) },
    },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });

  const { imageKey, ...agentRest } = agent;
  return {
    ...agentRest,
    imageUrl: agentImageUrlOrNull(agent.id, imageKey),
    recentRequestAt: recent?.createdAt ?? null,
  };
};

export const deleteAgent = async (workspaceId: string, agentId: string) => {
  const agent = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { id: true, workspace: { select: { organizationId: true } } },
  });

  if (!agent) throw new ServiceError("NOT_FOUND", "Agent not found");
  const { organizationId } = agent.workspace;

  // Every agent is deletable, the last one included: a workspace with no
  // agents is valid.
  const organizationIds = await db.$transaction(async (tx) => {
    // The organization's scope lock first, and only when one of its rules
    // names this agent: its rule is then deleted below. Before the
    // workspace's, because no transaction may wait for an organization's
    // lock while it holds a workspace's.
    if (await organizationRulesNameAgent(tx, organizationId, agentId)) {
      await lockScope(tx, { scope: "organization", organizationId });
    }
    // Policy scope BEFORE the agent row: every grant/rule write takes the
    // scope lock and then touches this row (its identity FK), so the opposite
    // order deadlocks against one. The row lock then holds off any new
    // identity naming this agent until the delete commits. The workspace in
    // the predicate doubles as the tenant fence.
    await lockScope(tx, { scope: "workspace", workspaceId });
    await tx.$queryRaw`SELECT id FROM agents WHERE id = ${agentId} AND vault_id = ${workspaceId} FOR UPDATE`;
    const changed = await dropPrincipalFromPolicyInTx(tx, {
      kind: "agent",
      id: agentId,
      workspaceId,
      organizationId,
    });
    await tx.agent.delete({ where: { id: agentId } });
    return changed;
  });
  // An organization rule went: every vault of the organization read it, so
  // each one's cached rules are flushed. Here and not in a caller, so no
  // caller can forget it. Never rejects. The agent's own workspace is
  // flushed by the caller, as before.
  await Promise.all(
    organizationIds.map((organizationId) =>
      flushGatewayCache({ organizationId }),
    ),
  );
};

export interface UpdateAgentInput {
  name: string;
}

export const updateAgent = async (
  workspaceId: string,
  agentId: string,
  patch: UpdateAgentInput,
) => {
  const trimmed = patch.name.trim();
  if (!trimmed || trimmed.length > 255) {
    throw new ServiceError(
      "BAD_REQUEST",
      "Name must be between 1 and 255 characters",
    );
  }

  const agent = await db.agent.findFirst({
    where: { id: agentId, workspaceId },
    select: { id: true },
  });
  if (!agent) throw new ServiceError("NOT_FOUND", "Agent not found");

  await db.agent.update({
    where: { id: agentId },
    data: { name: trimmed },
    // The bare update would read the whole row back — image_data included.
    select: { id: true },
  });
};
