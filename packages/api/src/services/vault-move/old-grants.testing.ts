import { randomUUID } from "node:crypto";
import { db, type Prisma } from "@onecli/db";
import type {
  ConnectionGrantInput,
  ConnectionGrantRequest,
} from "../../validations/grants";
import {
  compileConnectionStack,
  compileSecretGrant,
  conditionsCreateInput,
  defaultConnectionGrant,
  GRANT_SOURCE,
  type CompiledRule,
} from "../grants-compile";
import { lockScope, publishDraftInTx } from "../policy-service";

/**
 * Tests only: write grants the way 2.x did, as rows naming one agent, so
 * the move's suites can seed the data it moves. The product no longer
 * writes such rows (an agent with no profile row has no access), so this
 * is not the product's writer. It keeps that writer's shape: one item's
 * stack replaced in the workspace's draft, then the draft published.
 */

interface Scope {
  workspaceId: string;
  organizationId: string;
}

const replaceStack = async (
  scope: Scope,
  agentId: string,
  item: Prisma.PolicyRuleTargetWhereInput,
  rules: {
    rule: CompiledRule;
    target: Prisma.PolicyRuleTargetCreateWithoutRuleInput;
  }[],
  userId: string | null,
): Promise<{ ruleIds: string[] }> => {
  const base = { scope: "workspace" as const, workspaceId: scope.workspaceId };
  return db.$transaction(async (tx) => {
    await lockScope(tx, base);
    const agent = await tx.agent.findFirst({
      where: {
        id: agentId,
        workspaceId: scope.workspaceId,
        workspace: { organizationId: scope.organizationId },
      },
      select: { id: true },
    });
    if (!agent) throw new Error("old-grants: agent not in the workspace");
    await tx.policyRuleV2.deleteMany({
      where: {
        ...base,
        status: "draft",
        source: GRANT_SOURCE,
        identities: { some: { agentId } },
        targets: { some: item },
      },
    });
    const tail = await tx.policyRuleV2.aggregate({
      where: { ...base, status: "draft", isDefault: false },
      _max: { priority: true },
    });
    let priority = (tail._max.priority ?? 0) + 1;
    const ruleIds: string[] = [];
    for (const { rule, target } of rules) {
      const created = await tx.policyRuleV2.create({
        data: {
          ...base,
          status: "draft",
          generation: 0,
          priority: priority++,
          isDefault: false,
          enabled: true,
          source: GRANT_SOURCE,
          logicalId: randomUUID(),
          name: rule.name,
          action: rule.action,
          requireApproval: rule.requireApproval,
          conditions: conditionsCreateInput(rule.conditions ?? null),
          createdByUserId: userId,
          identities: { create: [{ agent: { connect: { id: agentId } } }] },
          targets: { create: [target] },
        },
        select: { id: true },
      });
      ruleIds.push(created.id);
    }
    await publishDraftInTx(tx, base, userId);
    return { ruleIds };
  });
};

/** A 2.x connection grant for one agent. */
export const setConnectionGrant = async (
  scope: Scope,
  agentId: string,
  connectionId: string,
  request: ConnectionGrantRequest,
  userId: string | null,
): Promise<{ ruleIds: string[] }> => {
  const connection = await db.appConnection.findUniqueOrThrow({
    where: { id: connectionId },
    select: { provider: true },
  });
  const input: ConnectionGrantInput =
    request.access === "default"
      ? defaultConnectionGrant(connection.provider)
      : request;
  const stack = compileConnectionStack(
    `Grant: ${agentId} · ${connectionId}`,
    connection.provider,
    input,
  );
  return replaceStack(
    scope,
    agentId,
    { appConnectionId: connectionId },
    stack.map((rule) => ({
      rule,
      target: {
        kind: "connection",
        appConnection: { connect: { id: connectionId } },
        appTools: rule.tools,
        ...(rule.method ? { method: rule.method } : {}),
      },
    })),
    userId,
  );
};

/** A 2.x secret grant for one agent. */
export const setSecretGrant = (
  scope: Scope,
  agentId: string,
  secretId: string,
  userId: string | null,
): Promise<{ ruleIds: string[] }> =>
  replaceStack(
    scope,
    agentId,
    { secretId },
    compileSecretGrant(`Grant: ${agentId} · ${secretId}`).map((rule) => ({
      rule,
      target: { kind: "secret", secret: { connect: { id: secretId } } },
    })),
    userId,
  );

/** Removes one agent's 2.x secret grant. */
export const removeSecretGrant = (
  scope: Scope,
  agentId: string,
  secretId: string,
  userId: string | null,
): Promise<{ ruleIds: string[] }> =>
  replaceStack(scope, agentId, { secretId }, [], userId);
