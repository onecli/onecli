import { randomUUID } from "node:crypto";
import { db } from "@onecli/db";
import { onAgentProfileChanged } from "../../lib/gateway-invalidate";
import { NoOwnerError } from "./audit";
import {
  getVaultMoveHooks,
  VaultAccessBusyError,
} from "../../providers/hooks/vault-move-hooks";
import {
  applyOrganizationPlan,
  CiphertextChangedError,
  PlanChangedError,
} from "./apply";
import { listOrganizationIds, loadOrganization } from "./load";
import {
  planHasWork,
  planOrganization,
  type OrganizationPlan,
  type PlanOptions,
} from "./plan";

/**
 * The vault data move over every organization: plan each
 * organization once, print the plan, and with `apply` write exactly that
 * plan. Ids and counts only in every line.
 */

export type OrganizationOutcome =
  | "moved"
  | "would move"
  | "refused"
  | "nothing to move"
  | "skipped: changed twice"
  | "skipped: sharing rows in use"
  | "skipped: no owner";

export interface MoveSummary {
  runId: string;
  apply: boolean;
  organizations: { organizationId: string; outcome: OrganizationOutcome }[];
  workspacesMoved: number;
  /** Workspaces whose agents differ, kept as one vault with the merge of
   * their grants. */
  workspacesMerged: number;
  /** Permission rows a merge made ask. */
  permissionsMadeAsk: number;
  workspacesSkipped: number;
  agentsMoved: number;
  agentsAttached: number;
  permissionsWritten: number;
  grantsDisabled: number;
  rulesRewritten: number;
  vaultsMade: number;
  itemsMoved: number;
  rulesCopied: number;
  /** Sharing rows copied to a new vault. Known only after an apply. */
  sharingRowsCopied: number;
  /** Whether this run gives vaults the organization's items. The three
   * counts below are printed only when it does. */
  linksOrganizationItems: boolean;
  /** Pairs of a vault and one of the organization's items its agents are
   * given: after an apply, the rows this run wrote. */
  itemLinks: number;
  /** Of those pairs, the ones whose row was there already. Known only
   * after an apply. */
  itemLinksAlreadyThere: number;
  /** The organization's items no vault of the plans was given. */
  organizationItemsNotGiven: number;
  /** Whether this run leaves the organization's items where they are,
   * unused, because the build cannot give a vault one. The count below is
   * printed only when it does. */
  leavesOrganizationItems: boolean;
  /** The organization's items left unused, over every organization of the
   * run that is moved or has nothing left to move. */
  organizationItemsLeftUnused: number;
  /** A workspace's items the agents of several of its new vaults use,
   * which became the organization's. */
  itemsMadeOrganizations: number;
  /** Rewritten rules that are off: listed, see `offRewriteLines`. */
  offRulesRewritten: number;
  /** Organizations refused, per reason. */
  refusedByReason: Record<string, number>;
  /** The ids named by those refusals, per reason. */
  refusedIdsByReason: Record<string, number>;
}

/** A refused organization's reasons, added to the end table's counts. */
const countRefusals = (summary: MoveSummary, plan: OrganizationPlan): void => {
  for (const r of plan.refusals) {
    summary.refusedByReason[r.reason] =
      (summary.refusedByReason[r.reason] ?? 0) + 1;
    summary.refusedIdsByReason[r.reason] =
      (summary.refusedIdsByReason[r.reason] ?? 0) + r.ids.length;
  }
};

const offRewrites = (plan: OrganizationPlan) =>
  plan.rewrites.filter((r) => !r.enabled);

/**
 * Rules that are off and name a moved or attached agent, under their own
 * heading. They are rewritten like the others, so a block does not stop
 * applying. Turned on later, such a rule applies to every agent of the
 * vault, not only the agents it named.
 */
const offRewriteLines = (plan: OrganizationPlan): string[] => {
  const off = offRewrites(plan);
  if (off.length === 0) return [];
  return [
    `org ${plan.organizationId}: rules that are off, rewritten to a vault (turned on, one applies to every agent of its vault):`,
    ...off.map(
      (r) =>
        `org ${plan.organizationId}:   rule ${r.ruleId} (${r.scope}): vaults ${r.vaultIds.join(" ")}`,
    ),
  ];
};

/**
 * One workspace's agents fall into several groups: each other group's new
 * vault, and what stops reaching it. The workspace's API keys keep
 * reaching the kept vault only, so they are listed, with the agents they
 * no longer find.
 */
const splitLines = (plan: OrganizationPlan): string[] =>
  plan.moves.flatMap((m) => {
    if (m.splits.length === 0) return [];
    const org = `org ${plan.organizationId}:`;
    const moved = m.splits.flatMap((s) => s.agentIds).sort();
    return [
      ...m.splits.map(
        (s) =>
          `${org} new vault ${s.ref} from ${m.workspaceId}: agents ${s.agentIds.join(" ")}, permissions ${s.permissions.length}, rules copied ${s.ruleCopies.length}, secrets moved ${s.secretIds.join(" ") || "none"}, connections moved ${s.connectionIds.join(" ") || "none"}`,
      ),
      ...(m.movedRuleIds.length > 0
        ? [
            `${org} rules of ${m.workspaceId} that named only agents now in a new vault, removed there (each new vault holds its copy): ${m.movedRuleIds.join(" ")}`,
          ]
        : []),
      `${org} API keys of ${m.workspaceId} reach only the kept vault from now on: ${m.apiKeyIds.join(" ") || "none"}`,
      `${org} agents those keys no longer reach: ${moved.join(" ")}`,
      `${org} a new vault has no API key`,
      // Only a build that has sharing rows copies them.
      ...(getVaultMoveHooks().copyVaultAccess
        ? [
            `${org} each new vault gets a copy of every sharing row of ${m.workspaceId}, read when the move is applied`,
          ]
        : []),
    ];
  });

/**
 * The organization's items each vault of the plan is given, and the ones
 * no vault of the plan is given. Ids only. Empty for a plan that names
 * none, which is every plan of a run that gives no such item.
 */
const sharedItemLines = (plan: OrganizationPlan): string[] => {
  const org = `org ${plan.organizationId}:`;
  return [
    ...plan.moves.flatMap((m) =>
      m.scopeChanges.length > 0
        ? [
            `${org} items of ${m.workspaceId} that become the organization's, because the agents of several of its vaults use them: ${m.scopeChanges.map((c) => c.id).join(" ")}`,
          ]
        : [],
    ),
    ...plan.attaches.flatMap((a) =>
      a.sharedItemIds.length > 0
        ? [
            `${org} vault ${a.vaultId} is given the organization's items its attached agents hold: ${a.sharedItemIds.join(" ")}`,
          ]
        : [],
    ),
    ...plan.moves.flatMap((m) => [
      ...(m.sharedItemIds.length > 0
        ? [
            `${org} vault ${m.workspaceId} is given the organization's items its agents hold: ${m.sharedItemIds.join(" ")}`,
          ]
        : []),
      ...m.splits.flatMap((s) =>
        s.sharedItemIds.length > 0
          ? [
              `${org} new vault ${s.ref} is given the organization's items its agents hold: ${s.sharedItemIds.join(" ")}`,
            ]
          : [],
      ),
    ]),
    ...(plan.unlinkedOrganizationItemIds.length > 0
      ? [
          `${org} the organization's items no vault of this plan is given: ${plan.unlinkedOrganizationItemIds.join(" ")}`,
        ]
      : []),
    ...(plan.unusedOrganizationItemIds.length > 0
      ? [
          `${org} organization items left unused (this build cannot share them): ${plan.unusedOrganizationItemIds.join(" ")}`,
        ]
      : []),
  ];
};

const planLines = (plan: OrganizationPlan): string[] => [
  ...plan.moves.map(
    (m) =>
      `org ${plan.organizationId}: keep vault ${m.workspaceId}, agents ${m.agentIds.length}, permissions ${m.permissions.length}, grants disabled ${m.grantRuleIds.length}${m.merged ? `, merged (agents differ, an item is used by several of them), made ask ${m.permissionsMadeAsk}` : ""}`,
  ),
  ...splitLines(plan),
  ...sharedItemLines(plan),
  ...plan.attaches.map(
    (a) =>
      `org ${plan.organizationId}: attach to vault ${a.vaultId}: agents ${a.agentIds.join(" ")}, grants disabled ${a.grantRuleIds.length}, permissions ${a.permissions.length}, made ask ${a.permissionsMadeAsk}`,
  ),
  ...plan.rewrites.map(
    (r) =>
      `org ${plan.organizationId}: rewrite rule ${r.ruleId} (${r.scope}): agents ${r.agentIds.length} to vaults ${r.vaultIds.join(" ")}`,
  ),
  ...offRewriteLines(plan),
  ...plan.refusals.map(
    (r) => `org ${plan.organizationId}: ${r.reason}: ${r.ids.join(" ")}`,
  ),
  ...(plan.skippedWorkspaceIds.length > 0
    ? [
        `org ${plan.organizationId}: workspaces skipped (already vaults): ${plan.skippedWorkspaceIds.length}`,
      ]
    : []),
];

export const runVaultMove = async (opts: {
  apply: boolean;
  print: (line: string) => void;
  organizationIds?: string[];
  /**
   * Give each vault the organization's items its agents hold, instead of
   * refusing an organization that holds any. Only with a build that can
   * write such a row: asked of a build that cannot, the run leaves those
   * items unused, as it does without this. The product's command sets it:
   * the agent's readers and the gateway read those rows. It changes no
   * item's owner.
   */
  linkOrganizationItems?: boolean;
  /**
   * Also let a workspace's item that several new vaults use become the
   * organization's (`PlanOptions.promotesWorkspaceItems`). Tests only:
   * the product never sets it, because the workspace lists and the
   * connection lookup do not read the rows yet.
   */
  promoteWorkspaceItems?: boolean;
}): Promise<MoveSummary> => {
  const runId = randomUUID();
  // A build with no way to write such a row cannot share an
  // organization's item with a vault at all. It moves the organization
  // without them: they stay where they are, unused. A build that can
  // write one refuses such an organization until it is asked to.
  const canLinkItems = Boolean(getVaultMoveHooks().linkItems);
  const options: PlanOptions = {
    linksOrganizationItems: opts.linkOrganizationItems === true && canLinkItems,
    promotesWorkspaceItems: opts.promoteWorkspaceItems === true,
    leavesOrganizationItems: !canLinkItems,
  };
  const summary: MoveSummary = {
    runId,
    apply: opts.apply,
    organizations: [],
    workspacesMoved: 0,
    workspacesMerged: 0,
    permissionsMadeAsk: 0,
    workspacesSkipped: 0,
    agentsMoved: 0,
    agentsAttached: 0,
    permissionsWritten: 0,
    grantsDisabled: 0,
    rulesRewritten: 0,
    vaultsMade: 0,
    itemsMoved: 0,
    rulesCopied: 0,
    sharingRowsCopied: 0,
    linksOrganizationItems: options.linksOrganizationItems,
    itemLinks: 0,
    itemLinksAlreadyThere: 0,
    organizationItemsNotGiven: 0,
    leavesOrganizationItems: options.leavesOrganizationItems === true,
    organizationItemsLeftUnused: 0,
    itemsMadeOrganizations: 0,
    offRulesRewritten: 0,
    refusedByReason: {},
    refusedIdsByReason: {},
  };
  const ids = opts.organizationIds ?? (await listOrganizationIds(db));
  for (const organizationId of ids) {
    const planNow = async () =>
      planOrganization(await loadOrganization(db, organizationId), options);
    let plan = await planNow();
    for (const line of planLines(plan)) opts.print(line);
    summary.workspacesSkipped += plan.skippedWorkspaceIds.length;
    const record = (outcome: OrganizationOutcome) =>
      summary.organizations.push({ organizationId, outcome });
    if (plan.refusals.length > 0) {
      countRefusals(summary, plan);
      record("refused");
      continue;
    }
    if (!planHasWork(plan)) {
      // Moved already: its items are as unused as after the first run.
      summary.organizationItemsLeftUnused +=
        plan.unusedOrganizationItemIds.length;
      record("nothing to move");
      continue;
    }
    if (!opts.apply) {
      const splits = plan.moves.flatMap((m) => m.splits);
      summary.workspacesMoved += plan.moves.length;
      summary.workspacesMerged += plan.moves.filter((m) => m.merged).length;
      summary.permissionsMadeAsk += [...plan.moves, ...plan.attaches].reduce(
        (n, m) => n + m.permissionsMadeAsk,
        0,
      );
      summary.vaultsMade += splits.length;
      summary.itemsMoved += splits.reduce(
        (n, s) => n + s.secretIds.length + s.connectionIds.length,
        0,
      );
      summary.rulesCopied += splits.reduce(
        (n, s) => n + s.ruleCopies.length,
        0,
      );
      summary.agentsMoved +=
        plan.moves.reduce((n, m) => n + m.agentIds.length, 0) +
        splits.reduce((n, s) => n + s.agentIds.length, 0);
      summary.agentsAttached += plan.attaches.reduce(
        (n, a) => n + a.agentIds.length,
        0,
      );
      summary.permissionsWritten +=
        [...plan.moves, ...plan.attaches].reduce(
          (n, m) => n + m.permissions.length,
          0,
        ) + splits.reduce((n, s) => n + s.permissions.length, 0);
      summary.rulesRewritten += plan.rewrites.length;
      summary.offRulesRewritten += offRewrites(plan).length;
      summary.itemLinks +=
        [...plan.moves, ...plan.attaches].reduce(
          (n, m) => n + m.sharedItemIds.length,
          0,
        ) + splits.reduce((n, s) => n + s.sharedItemIds.length, 0);
      summary.organizationItemsNotGiven +=
        plan.unlinkedOrganizationItemIds.length;
      summary.organizationItemsLeftUnused +=
        plan.unusedOrganizationItemIds.length;
      summary.itemsMadeOrganizations += plan.moves.reduce(
        (n, m) => n + m.scopeChanges.length,
        0,
      );
      summary.grantsDisabled +=
        [...plan.moves, ...plan.attaches].reduce(
          (n, m) => n + m.grantRuleIds.length,
          0,
        ) + splits.reduce((n, s) => n + s.enabledGrantRuleIds.length, 0);
      record("would move");
      continue;
    }
    // Retry once when the organization changed since its plan; the new
    // plan is printed before it runs.
    let outcome: OrganizationOutcome | null = null;
    for (let attempt = 0; attempt < 2 && outcome === null; attempt++) {
      try {
        const applied = await applyOrganizationPlan(plan, runId, [], options);
        summary.workspacesMoved += applied.counts.workspacesMoved;
        summary.workspacesMerged += applied.counts.workspacesMerged;
        summary.permissionsMadeAsk += applied.counts.permissionsMadeAsk;
        summary.agentsMoved += applied.counts.agentsMoved;
        summary.agentsAttached += applied.counts.agentsAttached;
        summary.permissionsWritten += applied.counts.permissionsWritten;
        summary.grantsDisabled += applied.counts.grantsDisabled;
        summary.rulesRewritten += applied.counts.rulesRewritten;
        summary.vaultsMade += applied.counts.vaultsMade;
        summary.itemsMoved += applied.counts.itemsMoved;
        summary.rulesCopied += applied.counts.rulesCopied;
        summary.sharingRowsCopied += applied.counts.sharingRowsCopied;
        summary.itemLinks += applied.counts.itemLinksWritten;
        summary.itemLinksAlreadyThere +=
          applied.itemLinks.length - applied.counts.itemLinksWritten;
        summary.organizationItemsNotGiven +=
          plan.unlinkedOrganizationItemIds.length;
        // The plan that ran: the apply writes nothing about these items.
        summary.organizationItemsLeftUnused +=
          plan.unusedOrganizationItemIds.length;
        summary.itemsMadeOrganizations += applied.counts.itemsMadeOrganizations;
        // Each pair, with the row that gives the vault the item.
        for (const link of applied.itemLinks) {
          opts.print(
            `org ${organizationId}: vault ${link.vaultId} given ${link.kind} ${link.itemId} by row ${link.linkId}${link.written ? "" : " (there already, not written)"}`,
          );
        }
        for (const v of applied.vaultsMade) {
          opts.print(
            `org ${organizationId}: new vault ${v.ref} is ${v.vaultId}`,
          );
        }
        // Every split workspace, with or without such rows: a person
        // removed from the workspace later keeps the new vaults until
        // removed there, so the copies are named.
        for (const m of plan.moves) {
          if (m.splits.length === 0) continue;
          if (!getVaultMoveHooks().copyVaultAccess) continue;
          const copies = applied.sharingCopies
            .filter((c) => c.workspaceId === m.workspaceId)
            .map((c) => `${c.sourceId} ${c.targetId} ${c.vaultId}`);
          opts.print(
            `org ${organizationId}: sharing rows of ${m.workspaceId} copied (source row, new row, new vault): ${copies.join("; ") || "none"}`,
          );
        }
        // The plan that ran: the apply writes exactly its rewrites.
        summary.offRulesRewritten += offRewrites(plan).length;
        // After the commit: each kept vault's agents now resolve through
        // its profile. Never rejects. A new vault needs no flush: the
        // gateway keys its cache by the vault's id, which is new, and an
        // agent that left is cached under the kept vault, flushed here.
        await Promise.all(applied.vaultIds.map(onAgentProfileChanged));
        outcome = "moved";
      } catch (error) {
        if (error instanceof NoOwnerError) {
          outcome = "skipped: no owner";
        } else if (error instanceof VaultAccessBusyError) {
          // Someone is changing who the workspace is given to. The move
          // gave up, wrote nothing, and does not try again in this run.
          opts.print(
            `org ${organizationId}: sharing rows of ${error.workspaceId} are in use, nothing written, run again`,
          );
          outcome = "skipped: sharing rows in use";
        } else if (
          error instanceof PlanChangedError ||
          error instanceof CiphertextChangedError
        ) {
          if (attempt === 1) {
            outcome = "skipped: changed twice";
            break;
          }
          plan = await planNow();
          opts.print(
            `org ${organizationId}: changed since its plan, planned again`,
          );
          for (const line of planLines(plan)) opts.print(line);
          if (plan.refusals.length > 0) {
            // The end table names the reason, as for a first plan.
            countRefusals(summary, plan);
            outcome = "refused";
          } else if (!planHasWork(plan)) {
            summary.organizationItemsLeftUnused +=
              plan.unusedOrganizationItemIds.length;
            outcome = "nothing to move";
          }
        } else {
          throw error;
        }
      }
    }
    record(outcome ?? "skipped: changed twice");
  }
  return summary;
};

/** The table printed at the end: one line per outcome and per reason. */
export const summaryLines = (s: MoveSummary): string[] => {
  const byOutcome = new Map<string, number>();
  for (const o of s.organizations) {
    byOutcome.set(o.outcome, (byOutcome.get(o.outcome) ?? 0) + 1);
  }
  return [
    `run ${s.runId} (${s.apply ? "apply" : "dry run, nothing written"})`,
    ...[...byOutcome.entries()]
      .sort()
      .map(([k, n]) => `organizations ${k}: ${n}`),
    ...Object.entries(s.refusedByReason)
      .sort()
      .map(
        ([k, n]) =>
          `refused, ${k}: organizations ${n}, ids ${s.refusedIdsByReason[k] ?? 0}`,
      ),
    `workspaces ${s.apply ? "moved" : "to move"}: ${s.workspacesMoved}`,
    `workspaces merged into one vault: ${s.workspacesMerged}`,
    `permissions made ask by a merge: ${s.permissionsMadeAsk}`,
    `workspaces skipped (already vaults): ${s.workspacesSkipped}`,
    `vaults kept: ${s.workspacesMoved}`,
    `vaults made: ${s.vaultsMade}`,
    `secrets and connections moved to a new vault: ${s.itemsMoved}`,
    `rules copied to a new vault: ${s.rulesCopied}`,
    ...(s.apply
      ? [`sharing rows copied to a new vault: ${s.sharingRowsCopied}`]
      : []),
    ...(s.linksOrganizationItems
      ? [
          `rows that give a vault one of the organization's items, ${s.apply ? "written" : "to write at most"}: ${s.itemLinks}`,
          ...(s.apply
            ? [`of those pairs, rows there already: ${s.itemLinksAlreadyThere}`]
            : []),
          `the organization's items no vault was given: ${s.organizationItemsNotGiven}`,
          `items that ${s.apply ? "became" : "would become"} the organization's: ${s.itemsMadeOrganizations}`,
        ]
      : []),
    ...(s.leavesOrganizationItems
      ? [
          `organization items left unused (this build cannot share them): ${s.organizationItemsLeftUnused}`,
        ]
      : []),
    `agents moved: ${s.agentsMoved}`,
    `agents attached to their vault: ${s.agentsAttached}`,
    `rules written: ${s.permissionsWritten}`,
    `rules disabled: ${s.grantsDisabled}`,
    `rules naming an agent rewritten: ${s.rulesRewritten}`,
    `of those, rules that are off: ${s.offRulesRewritten}`,
  ];
};

/** Exit 1 when any organization was refused or skipped. */
export const exitCodeOf = (s: MoveSummary): number =>
  s.organizations.some(
    (o) => o.outcome === "refused" || o.outcome.startsWith("skipped"),
  )
    ? 1
    : 0;
