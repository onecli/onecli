import { randomUUID } from "node:crypto";
import { db, Prisma } from "@onecli/db";
import { generateWorkspaceId } from "../../lib/ids";
import { vaultAccessProfileCreate } from "../access-profile-service";
import { slugify } from "../organization-service";
import {
  lockScope,
  PERMISSION_SOURCE,
  publishDraftInTx,
} from "../policy-service";
import { conditionsCreateInput } from "../grants-compile";
import {
  getVaultMoveHooks,
  type ItemLinkRequest,
  type ItemLinkResult,
  type VaultAccessCopy,
} from "../../providers/hooks/vault-move-hooks";
import { writeMoveAuditRow, type MoveAuditCounts } from "./audit";
import { loadOrganization } from "./load";
import {
  planFingerprint,
  planHasWork,
  planOrganization,
  removedRulesWithoutCopy,
  type IdentityRewrite,
  type MoveTarget,
  type OrganizationPlan,
  type PermissionCopy,
  type PlanOptions,
  type VaultSplit,
} from "./plan";
import { moveRecordTable, type MoveRecordRow } from "./record";
import { changedSinceReseal, type Resealed } from "./reseal";

/**
 * The write half of the vault data move. One
 * transaction per organization, at READ COMMITTED, so a failure leaves
 * that organization exactly as it was.
 */

export const MOVE_TX_OPTIONS = { timeout: 120_000, maxWait: 10_000 };

/** The plan changed between the print and the locks. */
export class PlanChangedError extends Error {
  constructor(readonly organizationId: string) {
    super("the organization changed since its plan");
  }
}

/** A source row's ciphertext changed between the reseal and the locks. */
export class CiphertextChangedError extends Error {
  constructor(readonly ids: string[]) {
    super("a source value changed since it was read");
  }
}

const targetCreate = (
  t: MoveTarget,
): Prisma.PolicyRuleTargetCreateWithoutRuleInput => ({
  kind: t.kind,
  appProvider: t.appProvider,
  appTools: t.appTools,
  appConnectionScope: t.appConnectionScope,
  secretScope: t.secretScope,
  hostPattern: t.hostPattern,
  pathPattern: t.pathPattern,
  method: t.method,
  ...(t.appConnectionId
    ? { appConnection: { connect: { id: t.appConnectionId } } }
    : {}),
  ...(t.secretId ? { secret: { connect: { id: t.secretId } } } : {}),
});

/**
 * Take the move's locks for one organization, in the product's order, so
 * a concurrent write waits and never deadlocks:
 *
 * 1. `vault-move:<org>`, a key only the move takes: two runs never race on
 *    one organization.
 * 2. The organization's policy scope lock, then each workspace's, sorted
 *    by id: the order `withVaultPolicyTx` uses (`permission-service.ts`),
 *    and every `/v1` grant and agent write takes one workspace lock first.
 *    No product transaction holds a workspace lock while it waits for the
 *    organization's, so taking the organization's first makes no cycle.
 * 3. Row locks last, `FOR UPDATE` in id order, as `deleteAgent` does after
 *    its scope lock.
 */
export const lockOrganization = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  workspaceIds: string[],
): Promise<void> => {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`vault-move:${organizationId}`}))`;
  await lockScope(tx, { scope: "organization", organizationId });
  for (const workspaceId of [...workspaceIds].sort()) {
    await lockScope(tx, { scope: "workspace", workspaceId });
  }
  if (workspaceIds.length > 0) {
    await tx.$queryRaw`
      SELECT a.id FROM agents a JOIN vaults w ON w.id = a.vault_id
       WHERE w.organization_id = ${organizationId}
         AND a.vault_id IN (${Prisma.join(workspaceIds)})
       ORDER BY a.id FOR UPDATE OF a`;
  }
};

/**
 * The source ciphertexts under the lock, for the retry check.
 *
 * NOT FED YET: the run passes no list, because the move copies no stored
 * value today, so in the product this reads nothing. The copy of a stored
 * key that several vaults need is what will pass one. Whoever passes it
 * must read and seal the values again after a `CiphertextChangedError`,
 * before the second try: the list of the first try is stale by then.
 */
const currentCiphertexts = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  resealed: readonly Resealed[],
): Promise<Map<string, string | null>> => {
  const ids = resealed.map((r) => r.from.id).sort();
  const current = new Map<string, string | null>();
  if (ids.length === 0) return current;
  const rows = await tx.$queryRaw<{ id: string; value: string | null }[]>`
    SELECT s.id, s.encrypted_value AS value FROM secrets s
      LEFT JOIN vaults w ON w.id = s.vault_id
     WHERE s.id IN (${Prisma.join(ids)})
       AND (s.organization_id = ${organizationId} OR w.organization_id = ${organizationId})
     ORDER BY s.id FOR UPDATE OF s`;
  for (const r of rows) current.set(r.id, r.value);
  return current;
};

interface WorkspaceBase {
  scope: "workspace";
  workspaceId: string;
}

const workspaceBase = (workspaceId: string): WorkspaceBase => ({
  scope: "workspace",
  workspaceId,
});

/**
 * The slugs in use in one organization: a new vault's slug must differ
 * from each. Fenced by the organization, so another organization's slug
 * never renames a vault here. Exported for the test of that fence.
 */
export const organizationSlugs = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
): Promise<Set<string>> =>
  new Set(
    (
      await tx.workspace.findMany({
        where: { organizationId },
        select: { slug: true },
      })
    ).flatMap((w) => (w.slug === null ? [] : [w.slug])),
  );

/**
 * A new vault for one group of a split workspace: the workspace row, its
 * profile and its link, made the product's way. It gets no API key: the
 * workspace's keys keep reaching the kept vault only. Its sharing rows
 * are copied from the workspace by the build's hook, see the apply.
 * `slugs` holds every slug of the organization and gains the new one. A
 * slug taken since it was read rolls the organization back to be planned
 * again.
 */
const createVault = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  name: string,
  slugs: Set<string>,
): Promise<{ id: string; profileId: string }> => {
  const stem = slugify(name) || "vault";
  let slug = stem;
  for (let n = 2; slugs.has(slug); n++) slug = `${stem}-${n}`;
  slugs.add(slug);
  const id = generateWorkspaceId();
  try {
    const made = await tx.workspace.create({
      data: {
        id,
        name,
        slug,
        organizationId,
        accessProfile: vaultAccessProfileCreate(organizationId),
      },
      select: { accessProfile: { select: { profileId: true } } },
    });
    const profileId = made.accessProfile?.profileId;
    if (!profileId) throw new Error("vault-move: link not written");
    // No one else knows the id yet. Taken so the publish below holds its
    // scope's lock like every other publish.
    await lockScope(tx, workspaceBase(id));
    return { id, profileId };
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new PlanChangedError(organizationId);
    }
    throw error;
  }
};

/**
 * A group's grants, row for row, in their order, as permission rows on
 * the vault's profile, behind every rule the vault already has.
 * Conditions, rate limits, tools and methods ride along, so a limited
 * grant stays limited and two catch-alls stay two. Returns how many.
 */
const writePermissions = async (
  tx: Prisma.TransactionClient,
  base: WorkspaceBase,
  profileId: string,
  copies: readonly PermissionCopy[],
  records: MoveRecordRow[],
): Promise<number> => {
  const tail = await tx.policyRuleV2.aggregate({
    where: { ...base, status: "draft", isDefault: false },
    _max: { priority: true },
  });
  let priority = (tail._max.priority ?? 0) + 1;
  for (const copy of copies) {
    const created = await tx.policyRuleV2.create({
      data: {
        ...base,
        status: "draft",
        generation: 0,
        priority: priority++,
        isDefault: false,
        enabled: true,
        source: PERMISSION_SOURCE,
        logicalId: randomUUID(),
        name: "Permission",
        action: copy.action,
        requireApproval: copy.requireApproval,
        rateLimit: copy.rateLimit,
        rateLimitWindow: copy.rateLimitWindow,
        // The grant writer's own mapping: null stays the column's null.
        conditions: conditionsCreateInput(copy.conditions),
        createdByUserId: null,
        identities: {
          create: [{ profile: { connect: { id: profileId } } }],
        },
        targets: { create: copy.targets.map(targetCreate) },
      },
      select: { id: true },
    });
    records.push({
      kind: "rule",
      sourceId: copy.fromRuleId,
      targetId: created.id,
    });
  }
  return copies.length;
};

const COPIED_RULE_SELECT = {
  priority: true,
  isDefault: true,
  enabled: true,
  source: true,
  name: true,
  description: true,
  action: true,
  rateLimit: true,
  rateLimitWindow: true,
  requireApproval: true,
  conditions: true,
  targets: {
    select: {
      kind: true,
      appProvider: true,
      appTools: true,
      appConnectionScope: true,
      appConnectionId: true,
      secretId: true,
      secretScope: true,
      hostPattern: true,
      pathPattern: true,
      method: true,
    },
    orderBy: { id: "asc" },
  },
} satisfies Prisma.PolicyRuleV2Select;

interface FilledVault {
  permissionsWritten: number;
  grantsDisabled: number;
  rulesCopied: number;
  itemsMoved: number;
}

/**
 * Fill one new vault from the workspace its group leaves. Every write
 * names the old workspace and its organization in its `WHERE`, and any
 * count other than the plan's rolls the organization back.
 *
 * In order: the workspace's rules that reach this group are copied (a
 * copy names this vault's profile, or no one, never an agent); the
 * group's grants become permission rows; its grant rows go with it, off;
 * the items only it uses, then its agents, change vault; each agent gets
 * the profile row; the vault publishes. Exported so a test can hold each
 * write to its own fence.
 */
export const fillNewVault = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  fromVaultId: string,
  vaultId: string,
  profileId: string,
  split: VaultSplit,
  records: MoveRecordRow[],
): Promise<FilledVault> => {
  const from = workspaceBase(fromVaultId);
  const base = workspaceBase(vaultId);
  const fence = { workspace: { organizationId } };
  records.push({ kind: "vault", sourceId: fromVaultId, targetId: vaultId });

  // The plan lists the copies in the workspace's rule order. Numbered
  // here, so two rules that shared a priority keep their order: a copy's
  // id is new, and ties are read by id.
  let position = 1;
  for (const copy of split.ruleCopies) {
    const rule = await tx.policyRuleV2.findFirst({
      where: { id: copy.fromRuleId, ...from, ...fence, status: "draft" },
      select: COPIED_RULE_SELECT,
    });
    if (!rule) throw new PlanChangedError(organizationId);
    const created = await tx.policyRuleV2.create({
      data: {
        ...base,
        status: "draft",
        generation: 0,
        priority: rule.isDefault ? rule.priority : position++,
        isDefault: rule.isDefault,
        enabled: rule.enabled,
        source: rule.source,
        logicalId: randomUUID(),
        name: rule.name,
        description: rule.description,
        action: rule.action,
        requireApproval: rule.requireApproval,
        rateLimit: rule.rateLimit,
        rateLimitWindow: rule.rateLimitWindow,
        conditions: conditionsCreateInput(rule.conditions),
        createdByUserId: null,
        ...(copy.named
          ? {
              identities: {
                create: [{ profile: { connect: { id: profileId } } }],
              },
            }
          : {}),
        targets: { create: rule.targets.map(targetCreate) },
      },
      select: { id: true },
    });
    records.push({
      kind: "rule",
      sourceId: copy.fromRuleId,
      targetId: created.id,
    });
  }
  const permissionsWritten = await writePermissions(
    tx,
    base,
    profileId,
    split.permissions,
    records,
  );

  // The group's grant rows: off, and in their agent's vault, where a
  // later delete of the agent looks for them. One write, so one fence.
  // The plan was computed again under the locks, so the rows that were on
  // are the ones it lists.
  const carried = await tx.policyRuleV2.updateMany({
    where: {
      id: { in: [...split.grantRuleIds] },
      ...from,
      ...fence,
      status: "draft",
    },
    data: { workspaceId: vaultId, enabled: false },
  });
  if (carried.count !== split.grantRuleIds.length) {
    throw new PlanChangedError(organizationId);
  }
  for (const id of split.grantRuleIds) {
    records.push({ kind: "rule", sourceId: id, targetId: id });
  }

  const secrets = await tx.secret.updateMany({
    where: {
      id: { in: [...split.secretIds] },
      scope: "workspace",
      workspaceId: fromVaultId,
      ...fence,
    },
    data: { workspaceId: vaultId },
  });
  const connections = await tx.appConnection.updateMany({
    where: {
      id: { in: [...split.connectionIds] },
      scope: "workspace",
      workspaceId: fromVaultId,
      ...fence,
    },
    data: { workspaceId: vaultId },
  });
  const agents = await tx.agent.updateMany({
    where: {
      id: { in: [...split.agentIds] },
      workspaceId: fromVaultId,
      ...fence,
    },
    data: { workspaceId: vaultId },
  });
  if (
    secrets.count !== split.secretIds.length ||
    connections.count !== split.connectionIds.length ||
    agents.count !== split.agentIds.length
  ) {
    throw new PlanChangedError(organizationId);
  }
  for (const id of split.secretIds) {
    records.push({ kind: "secret", sourceId: id, targetId: id });
  }
  for (const id of split.connectionIds) {
    records.push({ kind: "app_connection", sourceId: id, targetId: id });
  }
  await tx.agentProfile.createMany({
    data: split.agentIds.map((agentId) => ({
      agentId,
      profileId,
      organizationId,
    })),
  });
  for (const agentId of split.agentIds) {
    records.push({ kind: "agent", sourceId: agentId, targetId: agentId });
  }
  await publishDraftInTx(tx, base, null);
  return {
    permissionsWritten,
    grantsDisabled: split.enabledGrantRuleIds.length,
    rulesCopied: split.ruleCopies.length,
    itemsMoved: split.secretIds.length + split.connectionIds.length,
  };
};

/**
 * What a split leaves to remove in the workspace its groups left, before
 * that workspace publishes. Fenced by the workspace's organization.
 * Exported so a test can hold each delete to that fence.
 *
 * The draft rules the plan named: they named only agents now elsewhere,
 * and those agents' vaults hold the copies. Any other count means the
 * rows changed since the plan.
 *
 * Then the workspace's published rows that name only agents now
 * elsewhere, in every generation it keeps. Left there, such a row would
 * lose its last identity when the last of those agents is deleted, and a
 * rule with no identity is for everyone. An agent's own delete removes
 * them in the agent's workspace only, which is no longer this one.
 */
export const removeDepartedRules = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  workspaceId: string,
  ruleIds: readonly string[],
  departedAgentIds: readonly string[],
): Promise<void> => {
  const own = {
    ...workspaceBase(workspaceId),
    workspace: { organizationId },
  };
  if (ruleIds.length > 0) {
    const { count } = await tx.policyRuleV2.deleteMany({
      where: { id: { in: [...ruleIds] }, ...own, status: "draft" },
    });
    if (count !== ruleIds.length) throw new PlanChangedError(organizationId);
  }
  if (departedAgentIds.length > 0) {
    const agentId = { in: [...departedAgentIds] };
    await tx.policyRuleV2.deleteMany({
      where: {
        ...own,
        status: "published",
        identities: { some: { agentId }, every: { agentId } },
      },
    });
  }
};

export interface AppliedOrganization {
  counts: MoveAuditCounts;
  vaultIds: string[];
  /** Each new vault: the name the plan gave it, and the id it got. */
  vaultsMade: { ref: string; vaultId: string }[];
  /** Each sharing row copied to a new vault, with the workspace it came
   * from. */
  sharingCopies: (VaultAccessCopy & { workspaceId: string })[];
  /** Each item of the organization a vault of the plan is given: the row
   * that gives it, and whether this run wrote it. */
  itemLinks: ItemLinkResult[];
}

/**
 * A workspace's rules other than grants that name moved agents: each agent
 * identity on the draft rule is replaced by its vault's profile identity,
 * one per vault, on the same rule. Every agent of a vault has the
 * same grouping key, so the rule keeps matching exactly the same agents.
 * Only ever a workspace's rule: the read below finds no organization rule,
 * so one can never be given a vault's identity here.
 * Returns how many rules changed.
 */
const rewriteIdentities = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  rewrites: readonly IdentityRewrite[],
  profileOf: ReadonlyMap<string, string>,
): Promise<number> => {
  for (const r of rewrites) {
    // Fenced: a workspace rule of this organization, in the workspace the
    // plan read.
    const rule = await tx.policyRuleV2.findFirst({
      where: {
        id: r.ruleId,
        scope: "workspace",
        workspaceId: r.workspaceId,
        workspace: { organizationId },
        status: "draft",
      },
      select: { id: true },
    });
    if (!rule) throw new PlanChangedError(organizationId);
    const { count } = await tx.policyRuleIdentity.deleteMany({
      where: { ruleId: r.ruleId, agentId: { in: r.agentIds } },
    });
    if (count !== r.agentIds.length) throw new PlanChangedError(organizationId);
    await tx.policyRuleIdentity.createMany({
      data: r.vaultIds.map((vaultId) => {
        const profileId = profileOf.get(vaultId);
        if (!profileId) throw new Error("vault-move: no profile for a vault");
        return { ruleId: r.ruleId, profileId };
      }),
      // A rule in a vault may already name that vault's profile: it then
      // names it once.
      skipDuplicates: true,
    });
  }
  return rewrites.length;
};

/**
 * Disable the enabled draft grant rows the plan named, in this
 * organization's workspace scope. Any other count means the rows changed
 * since the plan. Returns how many were turned off. Exported so a test
 * can hold this write to its own fence and its own count.
 */
export const disableGrants = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  base: { scope: "workspace"; workspaceId: string },
  ids: readonly string[],
): Promise<number> => {
  if (ids.length === 0) return 0;
  const { count } = await tx.policyRuleV2.updateMany({
    where: {
      id: { in: [...ids] },
      ...base,
      workspace: { organizationId },
      status: "draft",
      enabled: true,
    },
    data: { enabled: false },
  });
  if (count !== ids.length) throw new PlanChangedError(organizationId);
  return count;
};

/**
 * Make the organization's each item the plan named, where it is: the row
 * keeps its id and its value, leaves its workspace, and is held by the
 * organization. Each write is held to the organization and to the
 * workspace the plan read the item in. Any other count means the rows
 * changed since the plan. Returns how many changed.
 *
 * An item held by the organization is in no vault until a row gives it to
 * one. Exported so a test can hold each write to its own fence.
 */
export const makeOrganizations = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  changes: readonly {
    id: string;
    kind: "secret" | "app_connection";
    workspaceId: string;
  }[],
): Promise<number> => {
  for (const change of changes) {
    const where = {
      id: change.id,
      scope: "workspace",
      workspaceId: change.workspaceId,
      workspace: { organizationId },
    };
    const data = { scope: "organization", organizationId, workspaceId: null };
    const { count } =
      change.kind === "secret"
        ? await tx.secret.updateMany({ where, data })
        : await tx.appConnection.updateMany({
            // A connection that borrows a key, or lends its own, works
            // only in its workspace.
            where: { ...where, sourceConnectionId: null },
            data,
          });
    if (count !== 1) throw new PlanChangedError(organizationId);
  }
  return changes.length;
};

/**
 * Write `plan` for its organization. Under the locks the plan is computed
 * again from the rows; any difference throws `PlanChangedError` and the
 * organization rolls back, so what runs is what was printed.
 *
 * `options` must be the ones the plan was made with: the second plan is
 * made with them, so a plan made with others is turned away as changed.
 * Each vault of the plan is given the organization's items the plan named
 * for it, through the build's hook, and a build without the hook stops
 * and writes nothing.
 */
export const applyOrganizationPlan = async (
  plan: OrganizationPlan,
  runId: string,
  resealed: readonly Resealed[] = [],
  options: PlanOptions = { linksOrganizationItems: false },
): Promise<AppliedOrganization> => {
  const { organizationId } = plan;
  if (plan.refusals.length > 0 || !planHasWork(plan)) {
    throw new Error("vault-move: nothing to apply for this organization");
  }
  return db.$transaction(
    async (tx) => {
      await lockOrganization(tx, organizationId, [
        ...plan.moves.map((m) => m.workspaceId),
        ...plan.attaches.map((a) => a.vaultId),
      ]);
      const input = await loadOrganization(tx, organizationId);
      const again = planOrganization(input, options);
      if (planFingerprint(again) !== planFingerprint(plan)) {
        throw new PlanChangedError(organizationId);
      }
      const changed = changedSinceReseal(
        resealed,
        await currentCiphertexts(tx, organizationId, resealed),
      );
      if (changed.length > 0) throw new CiphertextChangedError(changed);

      const records: MoveRecordRow[] = [];
      let permissionsWritten = 0;
      let grantsDisabled = 0;
      let agentsMoved = 0;
      // Every kept vault's profile first: the rewrites below name them.
      const profileOf = new Map<string, string>();
      for (const move of plan.moves) {
        const vaultId = move.workspaceId;
        // The kept vault gets its profile and link the product's way.
        const linked = await tx.workspace.update({
          where: { id: vaultId, organizationId },
          data: { accessProfile: vaultAccessProfileCreate(organizationId) },
          select: { accessProfile: { select: { profileId: true } } },
        });
        const profileId = linked.accessProfile?.profileId;
        if (!profileId) throw new Error("vault-move: link not written");
        profileOf.set(vaultId, profileId);
      }
      // Every new vault next, with its profile and link, so a rule can
      // name it. Its id is made here: the plan names it by its `ref`.
      const vaultsMade: { ref: string; vaultId: string }[] = [];
      const splits = plan.moves.flatMap((m) => m.splits);
      if (splits.length > 0) {
        const slugs = await organizationSlugs(tx, organizationId);
        for (const split of splits) {
          const made = await createVault(tx, organizationId, split.name, slugs);
          vaultsMade.push({ ref: split.ref, vaultId: made.id });
          profileOf.set(split.ref, made.profileId);
        }
      }
      const madeIdOf = new Map(vaultsMade.map((v) => [v.ref, v.vaultId]));
      let rulesCopied = 0;
      let itemsMoved = 0;
      const sharingCopies: AppliedOrganization["sharingCopies"] = [];
      // An attach vault's profile is the one the plan read under the locks
      // (the fingerprint matched), linked to that vault in this
      // organization.
      for (const a of plan.attaches) profileOf.set(a.vaultId, a.profileId);
      const rulesRewritten = await rewriteIdentities(
        tx,
        organizationId,
        plan.rewrites,
        profileOf,
      );
      for (const r of plan.rewrites) {
        records.push({ kind: "rule", sourceId: r.ruleId, targetId: r.ruleId });
      }
      for (const move of plan.moves) {
        const vaultId = move.workspaceId;
        const base = workspaceBase(vaultId);
        const profileId = profileOf.get(vaultId);
        if (!profileId) throw new Error("vault-move: link not written");
        records.push({ kind: "vault", sourceId: vaultId, targetId: vaultId });

        // A split workspace: each new vault gets a copy of the rows that
        // give people the workspace, so no one loses the agents and items
        // that leave it. Only the build knows that table. Before this
        // workspace's other writes, so an organization whose rows are in
        // use gives up early. Whatever was written rolls back with it.
        if (move.splits.length > 0) {
          const toVaultIds = move.splits.map((split) => {
            const madeId = madeIdOf.get(split.ref);
            if (!madeId) throw new Error("vault-move: new vault not written");
            return madeId;
          });
          const copies =
            (await getVaultMoveHooks().copyVaultAccess?.(
              tx,
              organizationId,
              vaultId,
              toVaultIds,
            )) ?? [];
          if (copies.length > 0 && moveRecordTable("vault_access") === null) {
            throw new Error("vault-move: a copied row with no record table");
          }
          for (const copy of copies) {
            records.push({
              kind: "vault_access",
              sourceId: copy.sourceId,
              targetId: copy.targetId,
            });
            sharingCopies.push({ ...copy, workspaceId: vaultId });
          }
        }

        if (move.agentIds.length > 0) {
          await tx.agentProfile.createMany({
            data: move.agentIds.map((agentId) => ({
              agentId,
              profileId,
              organizationId,
            })),
          });
        }
        agentsMoved += move.agentIds.length;
        for (const agentId of move.agentIds) {
          records.push({ kind: "agent", sourceId: agentId, targetId: agentId });
        }

        permissionsWritten += await writePermissions(
          tx,
          base,
          profileId,
          move.permissions,
          records,
        );

        // Every agent's grant rows, disabled, not deleted, so the proof can
        // read both. The gateway and the readers skip disabled rows, so no
        // agent has rows on two paths.
        grantsDisabled += await disableGrants(
          tx,
          organizationId,
          base,
          move.grantRuleIds,
        );
        for (const id of move.grantRuleIds) {
          records.push({ kind: "rule", sourceId: id, targetId: id });
        }
        // Every other group of the workspace, into its new vault.
        for (const split of move.splits) {
          const madeId = madeIdOf.get(split.ref);
          const madeProfileId = profileOf.get(split.ref);
          if (!madeId || !madeProfileId) {
            throw new Error("vault-move: new vault not written");
          }
          const filled = await fillNewVault(
            tx,
            organizationId,
            vaultId,
            madeId,
            madeProfileId,
            split,
            records,
          );
          permissionsWritten += filled.permissionsWritten;
          grantsDisabled += filled.grantsDisabled;
          rulesCopied += filled.rulesCopied;
          itemsMoved += filled.itemsMoved;
          agentsMoved += split.agentIds.length;
        }
        // A rule is removed here only after each new vault it reaches
        // got its copy, in this transaction. The record rows written
        // above tie the removed rule's id to each copy's id.
        const missing = removedRulesWithoutCopy(
          move,
          records.filter((r) => r.kind === "rule"),
        );
        if (missing.length > 0) {
          throw new Error("vault-move: a rule would be removed with no copy");
        }
        await removeDepartedRules(
          tx,
          organizationId,
          vaultId,
          move.movedRuleIds,
          move.splits.flatMap((s) => s.agentIds),
        );
        await publishDraftInTx(tx, base, null);
      }
      // Agents with no profile row in a vault: the row, the merged
      // permissions when the profile had none, then their grants off.
      let agentsAttached = 0;
      for (const a of plan.attaches) {
        const base: { scope: "workspace"; workspaceId: string } = {
          scope: "workspace",
          workspaceId: a.vaultId,
        };
        await tx.agentProfile.createMany({
          data: a.agentIds.map((agentId) => ({
            agentId,
            profileId: a.profileId,
            organizationId,
          })),
        });
        agentsAttached += a.agentIds.length;
        for (const agentId of a.agentIds) {
          records.push({ kind: "agent", sourceId: agentId, targetId: agentId });
        }
        permissionsWritten += await writePermissions(
          tx,
          base,
          a.profileId,
          a.permissions,
          records,
        );
        grantsDisabled += await disableGrants(
          tx,
          organizationId,
          base,
          a.grantRuleIds,
        );
        for (const id of a.grantRuleIds) {
          records.push({ kind: "rule", sourceId: id, targetId: id });
        }
        const rewritten = plan.rewrites.some(
          (r) => r.workspaceId === a.vaultId,
        );
        if (
          a.grantRuleIds.length > 0 ||
          a.permissions.length > 0 ||
          rewritten
        ) {
          await publishDraftInTx(tx, base, null);
        }
      }
      // The organization's own rules are never written, so never published.

      // Each vault of the plan is given the organization's items the plan
      // named for it, and no other vault any. After every vault exists.
      const scopeChanges = plan.moves.flatMap((m) =>
        m.scopeChanges.map((c) => ({ ...c, workspaceId: m.workspaceId })),
      );
      const linkRequests: ItemLinkRequest[] = [];
      const kindOf = (itemId: string): ItemLinkRequest["kind"] => {
        const held = [
          ...input.organizationItems.filter((i) => i.id === itemId),
          ...scopeChanges.filter((c) => c.id === itemId),
        ];
        const [only] = held;
        // No such item, or a secret and a connection that share the id:
        // the plan's list cannot say which is meant. Nothing is written.
        if (only === undefined || held.length !== 1) {
          throw new Error("vault-move: an item the plan names is not one row");
        }
        return only.kind;
      };
      for (const move of plan.moves) {
        for (const itemId of move.sharedItemIds) {
          linkRequests.push({
            kind: kindOf(itemId),
            itemId,
            vaultId: move.workspaceId,
          });
        }
        for (const split of move.splits) {
          const madeId = madeIdOf.get(split.ref);
          if (!madeId) throw new Error("vault-move: new vault not written");
          for (const itemId of split.sharedItemIds) {
            linkRequests.push({
              kind: kindOf(itemId),
              itemId,
              vaultId: madeId,
            });
          }
        }
      }
      for (const a of plan.attaches) {
        for (const itemId of a.sharedItemIds) {
          linkRequests.push({
            kind: kindOf(itemId),
            itemId,
            vaultId: a.vaultId,
          });
        }
      }
      let itemLinks: ItemLinkResult[] = [];
      const linkItems = getVaultMoveHooks().linkItems;
      // A plan made for a build that can give a vault such an item, run on
      // one that cannot. Before the first of these writes: an item that
      // becomes the organization's is always given to a vault, so this
      // stops that write too.
      if (linkRequests.length > 0 && !linkItems) {
        throw new Error(
          "vault-move: this build cannot give a vault an organization item",
        );
      }
      // First the items that become the organization's, then the rows
      // that give them to vaults: such a row can name only an item the
      // organization holds, and the database holds that too.
      const itemsMadeOrganizations = await makeOrganizations(
        tx,
        organizationId,
        scopeChanges,
      );
      for (const change of scopeChanges) {
        records.push({
          kind:
            change.kind === "secret" ? "secret_scope" : "app_connection_scope",
          sourceId: change.workspaceId,
          targetId: change.id,
        });
      }
      if (linkRequests.length > 0 && linkItems) {
        itemLinks = await linkItems(tx, organizationId, linkRequests);
        // The hook answers for exactly what was asked, and nothing else.
        const pairOf = (r: ItemLinkRequest) =>
          `${r.kind}\n${r.itemId}\n${r.vaultId}`;
        const asked = linkRequests.map(pairOf).sort();
        const answered = itemLinks.map(pairOf).sort();
        if (JSON.stringify(asked) !== JSON.stringify(answered)) {
          throw new Error("vault-move: an item was not given as asked");
        }
        for (const link of itemLinks) {
          if (!link.written) continue;
          records.push({
            kind: "item_vault_link",
            sourceId: link.itemId,
            targetId: link.linkId,
          });
        }
      }

      await tx.dataMoveOrigin.createMany({
        data: records.map((r) => ({ ...r, organizationId, runId })),
        skipDuplicates: true,
      });
      const counts: MoveAuditCounts = {
        workspacesMoved: plan.moves.length,
        workspacesMerged: plan.moves.filter((m) => m.merged).length,
        permissionsMadeAsk: [...plan.moves, ...plan.attaches].reduce(
          (n, m) => n + m.permissionsMadeAsk,
          0,
        ),
        vaultsKept: plan.moves.length,
        vaultsMade: vaultsMade.length,
        itemsMoved,
        rulesCopied,
        agentsMoved,
        agentsAttached,
        permissionsWritten,
        grantsDisabled,
        rulesRewritten,
        sharingRowsCopied: sharingCopies.length,
        itemLinksWritten: itemLinks.filter((l) => l.written).length,
        itemsMadeOrganizations,
      };
      await writeMoveAuditRow(tx, organizationId, runId, counts);
      return {
        counts,
        vaultIds: [
          ...plan.moves.map((m) => m.workspaceId),
          ...plan.attaches.map((a) => a.vaultId),
        ],
        vaultsMade,
        sharingCopies,
        itemLinks,
      };
    },
    {
      ...MOVE_TX_OPTIONS,
      isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted,
    },
  );
};
