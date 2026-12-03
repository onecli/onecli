import { db, Prisma } from "@onecli/db";

import { LLM_HOST_FRAGMENTS } from "../lib/llm-hosts";
import { seesOrgRules } from "../providers/access-check";
import type { ActivityPageParams } from "../validations/request-logs";
import {
  approvedByUserId,
  BLOCKED_BY_RULE_KEY,
  getMatchedRuleScope,
  type RequestLogEntry,
} from "./request-log-view";

export {
  isBlockedRequest,
  isRateLimitedRequest,
  isOwnKey,
  isDefaultDenied,
  getBlockedByRule,
  getApprovalDecision,
  isApprovalPending,
  isApprovalDenied,
  isApprovalApproved,
  getApprovalReason,
  getApprovalId,
  getConnectionLabel,
  getDatabaseRequestView,
  getStatement,
  getMatchedRuleName,
  getMatchedRuleScope,
} from "./request-log-view";
export type {
  RequestLogEntry,
  ApprovalDecision,
  DatabaseRequestView,
} from "./request-log-view";

/** Who is reading the logs — drives the org-rule redaction below. */
export interface RequestLogViewer {
  userId: string;
  organizationId: string;
}

/** Org-rule details are for whoever the access check says may read them.
 * No viewer reads as not allowed. */
const viewerSeesOrgRules = async (
  viewer: RequestLogViewer | undefined,
): Promise<boolean> => {
  if (!viewer) return false;
  return seesOrgRules(viewer.userId, viewer.organizationId);
};

/** Strip an ORG-decided rule's identifying details for a non-admin viewer:
 * the display name leaves `extra_data` (this object IS the raw payload the
 * client receives, including the detail dialog's raw dump) and the logical id
 * leaves the row DTO; `matched_rule_scope` stays so the UI can render
 * "decided by an organization rule". A v2 BLOCK/RATE decision carries the SAME
 * org rule's name in `blocked_by_rule` too — scrubbed with it (Activity is a
 * browsable bulk surface, held to the stricter admin-only visibility even
 * though the one-shot live 403/429 names the rule to the caller). Legacy
 * (old-model) rows carry no `matched_rule_scope`, so their `blocked_by_rule`
 * — always workspace-level — is untouched, as are workspace-scoped attributions. */
const redactOrgMatchedRule = (entry: RequestLogEntry): RequestLogEntry => {
  if (getMatchedRuleScope(entry) !== "organization") return entry;
  const data = { ...(entry.extraData as Record<string, unknown>) };
  delete data.matched_rule_name;
  delete data[BLOCKED_BY_RULE_KEY];
  return { ...entry, extraData: data, matchedRuleLogicalId: null };
};

export interface RequestLogPage {
  logs: RequestLogEntry[];
  nextCursor: { createdAt: string; id: string } | null;
}

const resolveAgentNames = async (
  workspaceId: string,
  agentIds: string[],
): Promise<Map<string, string>> => {
  if (agentIds.length === 0) return new Map();
  const agents = await db.agent.findMany({
    where: { id: { in: agentIds }, workspaceId },
    select: { id: true, name: true },
  });
  return new Map(agents.map((a) => [a.id, a.name]));
};

/** Resolve approver user ids → a display name (name, falling back to email). */
const resolveUserNames = async (
  userIds: string[],
): Promise<Map<string, string>> => {
  if (userIds.length === 0) return new Map();
  const users = await db.user.findMany({
    where: { id: { in: userIds } },
    select: { id: true, name: true, email: true },
  });
  return new Map(users.map((u) => [u.id, u.name ?? u.email]));
};

const collectApproverIds = (rows: { extraData: unknown }[]): string[] => [
  ...new Set(
    rows
      .map((r) => approvedByUserId(r.extraData))
      .filter((id): id is string => id !== null),
  ),
];

type RequestLogRow = Prisma.RequestLogGetPayload<object>;

const toEntry = (
  log: RequestLogRow,
  agentMap: Map<string, string>,
  userMap: Map<string, string>,
): RequestLogEntry => {
  const approverId = approvedByUserId(log.extraData);
  return {
    id: log.id,
    agentId: log.agentId,
    agentName: agentMap.get(log.agentId) ?? null,
    method: log.method,
    host: log.host,
    path: log.path,
    provider: log.provider,
    status: log.status,
    latencyMs: log.latencyMs,
    injectionCount: log.injectionCount,
    extraData: log.extraData,
    matchedRuleLogicalId: log.matchedRuleLogicalId,
    approvedBy: approverId ? (userMap.get(approverId) ?? null) : null,
    createdAt: log.createdAt.toISOString(),
  };
};

/**
 * Build the Prisma `where` for an activity query: workspace scope, the
 * optional agent and time window, the selected filter, and the keyset
 * pagination cursor. Pure and synchronous so it can be unit-tested without a
 * database. Params arrive parsed by `activityPageSchema`.
 */
export const buildActivityWhere = (
  workspaceId: string,
  params: Omit<ActivityPageParams, "limit"> = {},
): Prisma.RequestLogWhereInput => {
  const { cursor, filter = "all", agentId, from, to } = params;
  const where: Prisma.RequestLogWhereInput = { workspaceId };
  // Inside the workspace scope above: another workspace's agent id simply
  // matches nothing.
  if (agentId) where.agentId = agentId;
  if (from || to) {
    where.createdAt = {
      ...(from && { gte: new Date(from) }),
      ...(to && { lte: new Date(to) }),
    };
  }

  if (filter === "blocked") {
    where.status = { gte: 400 };
  } else if (filter === "hide-llm") {
    // Exclude AI-provider traffic: keep rows whose host contains none of the
    // known LLM host fragments (mirrors the gateway's is_llm_host).
    where.NOT = {
      OR: LLM_HOST_FRAGMENTS.map(
        (fragment): Prisma.RequestLogWhereInput => ({
          host: { contains: fragment, mode: "insensitive" },
        }),
      ),
    };
  }

  if (cursor) {
    where.OR = [
      { createdAt: { lt: new Date(cursor.createdAt) } },
      { createdAt: new Date(cursor.createdAt), id: { lt: cursor.id } },
    ];
  }

  return where;
};

export const getRequestLogs = async (
  workspaceId: string,
  params: ActivityPageParams = {},
  viewer?: RequestLogViewer,
): Promise<RequestLogPage> => {
  const limit = Math.min(params.limit ?? 50, 200);
  const where = buildActivityWhere(workspaceId, params);

  const logs = await db.requestLog.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit + 1,
  });

  const hasMore = logs.length > limit;
  const page = hasMore ? logs.slice(0, limit) : logs;

  const agentIds = [...new Set(page.map((l) => l.agentId))];
  const [agentMap, userMap, seesOrgRules] = await Promise.all([
    resolveAgentNames(workspaceId, agentIds),
    resolveUserNames(collectApproverIds(page)),
    viewerSeesOrgRules(viewer),
  ]);

  const lastLog = page[page.length - 1];
  const nextCursor =
    hasMore && lastLog
      ? { createdAt: lastLog.createdAt.toISOString(), id: lastLog.id }
      : null;

  const entries = page.map((l) => toEntry(l, agentMap, userMap));
  return {
    logs: seesOrgRules ? entries : entries.map(redactOrgMatchedRule),
    nextCursor,
  };
};
