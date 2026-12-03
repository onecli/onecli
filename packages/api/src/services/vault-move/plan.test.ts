import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { CiphertextOwner, CryptoService } from "../../lib/crypto-types";
import { initVaultMoveHooks } from "../../providers/hooks/vault-move-hooks";
import {
  agentsChangedBySplit,
  removedRulesWithoutCopy,
  groupingKey,
  mergePermissions,
  organizationItemsGivenTo,
  planFingerprint,
  planOrganization,
  reorderCanChange,
  tiedRulesThatCanDiffer,
  targetsCanOverlap,
  type MoveAgent,
  type MoveRule,
  type MoveTarget,
  type OrganizationInput,
  type OrganizationItem,
  type VaultAttach,
} from "./plan";
import {
  KINDS_WRITTEN_BY_MOVE,
  kindsWrittenByMove,
  MOVE_RECORD_KINDS,
  moveRecordSourceTable,
  moveRecordTable,
} from "./record";
import { changedSinceReseal, reseal, type SealedRow } from "./reseal";
import { CAN_SEAL } from "../../testing/crypto-stand-in";

const rule = (over: Partial<MoveRule> & { id: string }): MoveRule => ({
  logicalId: `${over.id}-l`,
  scope: "workspace",
  workspaceId: "ws",
  priority: 1,
  isDefault: false,
  enabled: true,
  source: "grant",
  name: "n",
  description: null,
  action: "allow",
  rateLimit: null,
  rateLimitWindow: null,
  requireApproval: false,
  conditions: null,
  identities: [],
  targets: [],
  ...over,
});

const named = (agentId: string) => [
  { agentId, userId: null, groupId: null, profileId: null },
];

const netTarget = (hostPattern: string): MoveTarget => ({
  kind: "network",
  appProvider: null,
  appTools: [],
  appConnectionScope: null,
  appConnectionId: null,
  secretId: null,
  secretScope: null,
  hostPattern,
  pathPattern: null,
  method: null,
});

const agent = (id: string, at: number, name = `agent ${id}`): MoveAgent => ({
  id,
  name,
  createdAt: new Date(at),
  hasProfile: false,
});

/** An organization's secret with its value stored in its row. */
const ORG_SECRET: OrganizationItem = {
  id: "s1",
  kind: "secret",
  storedInline: true,
};

const org = (
  rules: MoveRule[],
  over: Partial<OrganizationInput> = {},
): OrganizationInput => ({
  workspaceNames: ["Team"],
  organizationId: "org",
  linkedWorkspaceIds: [],
  organizationRules: [],
  organizationDraft: over.organizationRules ?? [],
  vaultsWithRowless: [],
  settledVaults: [],
  organizationItems: [],
  workspaces: [
    {
      id: "ws",
      name: "Team",
      agents: [agent("a", 1), agent("b", 2)],
      draft: rules,
      published: rules,
      borrowedFromElsewhere: [],
      items: [],
      apiKeyIds: [],
    },
  ],
  ...over,
});

describe("the vault move plan", () => {
  it("moves a workspace whose agents share their grants, copying the oldest's", () => {
    const plan = planOrganization(
      org([
        rule({ id: "g1", priority: 1, identities: named("a") }),
        rule({ id: "g2", priority: 2, identities: named("b") }),
      ]),
    );
    expect(plan.refusals).toEqual([]);
    expect(plan.moves).toHaveLength(1);
    expect(plan.moves[0]?.representativeId).toBe("a");
    expect(plan.moves[0]?.permissions.map((p) => p.fromRuleId)).toEqual(["g1"]);
    expect(plan.moves[0]?.grantRuleIds).toEqual(["g1", "g2"]);
  });

  it("disables and records only the grants that are on", () => {
    const off = rule({ id: "g0", identities: named("a"), enabled: false });
    const plan = planOrganization(
      org([
        off,
        rule({ id: "g1", priority: 1, identities: named("a") }),
        rule({ id: "g2", priority: 2, identities: named("b") }),
      ]),
    );
    expect(plan.moves[0]?.grantRuleIds).toEqual(["g1", "g2"]);
  });

  describe("an agent with no profile row in a vault", () => {
    const profile = (profileId: string) => [
      { agentId: null, userId: null, groupId: null, profileId },
    ];
    const vault = (
      rules: MoveRule[],
      agentIds = ["x"],
    ): OrganizationInput["vaultsWithRowless"][number] => ({
      vaultId: "v",
      profileId: "p",
      agentIds,
      draft: rules,
      published: rules,
      borrowedFromElsewhere: [],
    });
    const only = (v: OrganizationInput["vaultsWithRowless"][number]) =>
      planOrganization(org([], { workspaces: [], vaultsWithRowless: [v] }));
    const perm = (id: string, priority: number, host: string) =>
      rule({
        id,
        priority,
        workspaceId: "v",
        source: "permission",
        identities: profile("p"),
        targets: [netTarget(host)],
      });
    const grant = (id: string, priority: number, host: string, agent = "x") =>
      rule({
        id,
        priority,
        workspaceId: "v",
        identities: named(agent),
        targets: [netTarget(host)],
      });

    const attach = (over: Partial<VaultAttach> = {}): VaultAttach => ({
      vaultId: "v",
      profileId: "p",
      agentIds: ["x"],
      grantRuleIds: [],
      permissions: [],
      permissionsMadeAsk: 0,
      sharedItemIds: [],
      ...over,
    });

    it("attaches it and keeps the vault's permission rows when the profile has some", () => {
      const plan = only(
        vault([perm("p1", 1, "a.example"), grant("g1", 2, "b.example")]),
      );
      expect(plan.refusals).toEqual([]);
      expect(plan.attaches).toEqual([attach({ grantRuleIds: ["g1"] })]);
    });

    it("attaches it with nothing to carry when there are no grants and no permissions", () => {
      expect(only(vault([])).attaches).toEqual([attach()]);
    });

    it("attaches agents that differ, merging their grants when the profile has no permission rows", () => {
      const plan = only(
        vault(
          [
            grant("g1", 1, "a.example"),
            grant("g2", 2, "a.example", "y"),
            grant("g3", 3, "b.example", "y"),
          ],
          ["x", "y"],
        ),
      );
      expect(plan.refusals).toEqual([]);
      const [a] = plan.attaches;
      expect(a?.agentIds).toEqual(["x", "y"]);
      expect(a?.grantRuleIds).toEqual(["g1", "g2", "g3"]);
      // a.example both hold: as it is. b.example only y holds: ask.
      expect(
        a?.permissions.map((p) => [
          p.targets[0]?.hostPattern,
          p.action,
          p.requireApproval,
        ]),
      ).toEqual([
        ["a.example", "allow", false],
        ["b.example", "allow", true],
      ]);
      expect(a?.permissionsMadeAsk).toBe(1);
    });

    it("links the organization's items the attached agents hold, only when the profile has no permission rows", () => {
      const item = rule({
        id: "g1",
        priority: 1,
        workspaceId: "v",
        identities: named("x"),
        targets: [
          {
            ...netTarget("x"),
            kind: "secret",
            hostPattern: null,
            secretId: "s1",
          },
        ],
      });
      const plan = (rules: MoveRule[]) =>
        planOrganization(
          org([], {
            workspaces: [],
            vaultsWithRowless: [vault(rules)],
            organizationItems: [ORG_SECRET],
          }),
          { linksOrganizationItems: true },
        );
      expect(plan([item]).attaches[0]?.sharedItemIds).toEqual(["s1"]);
      expect(plan([item]).unlinkedOrganizationItemIds).toEqual([]);
      const withPerm = plan([
        perm("p1", 1, "a.example"),
        { ...item, priority: 2 },
      ]);
      expect(withPerm.attaches[0]?.sharedItemIds).toEqual([]);
      expect(withPerm.attaches[0]?.permissions).toEqual([]);
    });

    it("rewrites a rule that is off and names the agent", () => {
      const off = rule({
        id: "b1",
        workspaceId: "v",
        source: "custom",
        action: "block",
        enabled: false,
        identities: named("x"),
      });
      const plan = only(vault([off]));
      expect(plan.refusals).toEqual([]);
      expect(plan.rewrites).toEqual([
        {
          ruleId: "b1",
          scope: "workspace",
          workspaceId: "v",
          agentIds: ["x"],
          vaultIds: ["v"],
          enabled: false,
        },
      ]);
    });

    it("refuses a borrowed key and an unpublished draft", () => {
      const v = vault([]);
      v.borrowedFromElsewhere = ["c9"];
      expect(only(v).refusals).toEqual([
        { reason: "not supported yet: borrowed key", ids: ["c9"] },
      ]);
      const d = vault([grant("g1", 1, "a.example")]);
      d.draft = [];
      expect(only(d).refusals.map((r) => r.reason)).toContain(
        "refused: unpublished draft",
      );
    });
  });

  it("puts conditions and the rate limit in the grouping key", () => {
    const a = rule({ id: "g1", identities: named("a") });
    const limited = rule({
      id: "g2",
      identities: named("b"),
      conditions: [{ target: "path", operator: "contains", value: "x" }],
    });
    const rated = rule({ id: "g3", identities: named("b"), rateLimit: 5 });
    expect(groupingKey("a", [a, limited], [])).not.toBe(
      groupingKey("b", [a, limited], []),
    );
    expect(groupingKey("a", [a, rated], [])).not.toBe(
      groupingKey("b", [a, rated], []),
    );
    // Two groups: the workspace is split, not refused.
    const plan = planOrganization(org([a, limited]));
    expect(plan.refusals).toEqual([]);
    expect(plan.moves[0]?.splits.map((s) => s.agentIds)).toEqual([["b"]]);
  });

  it("rewrites a workspace rule other than a grant naming agents to their vault, and refuses the organization when an organization rule names an agent", () => {
    // Both agents carry the same rules, so they stay one vault.
    const custom = rule({
      id: "c1",
      source: "custom",
      action: "block",
      identities: [...named("a"), ...named("b")],
    });
    const orgRule = rule({
      id: "o1",
      scope: "organization",
      workspaceId: null,
      source: "custom",
      identities: [...named("a"), ...named("b")],
    });
    expect(planOrganization(org([custom]))).toMatchObject({
      refusals: [],
      rewrites: [
        {
          ruleId: "c1",
          scope: "workspace",
          workspaceId: "ws",
          agentIds: ["a", "b"],
          vaultIds: ["ws"],
          enabled: true,
        },
      ],
    });
    // The same rule at the organization: its vault could be deleted
    // later, and the rule would be left for everyone. Nothing is planned.
    const plan = planOrganization(
      org([custom], { organizationRules: [orgRule] }),
    );
    expect(plan.refusals).toEqual([
      {
        reason: "not supported yet: an organization rule naming an agent",
        ids: ["o1"],
      },
    ]);
    expect(plan.moves).toEqual([]);
    expect(plan.rewrites).toEqual([]);
    // An organization rule naming an agent of no workspace that moves
    // does not refuse.
    expect(
      planOrganization(
        org([custom], {
          organizationRules: [{ ...orgRule, identities: named("zz") }],
        }),
      ).refusals,
    ).toEqual([]);
  });

  it("refuses an organization draft that differs from what is live, when an organization rule names a moved agent", () => {
    const orgRule = rule({
      id: "o1",
      scope: "organization",
      workspaceId: null,
      source: "custom",
      identities: [...named("a"), ...named("b")],
    });
    const plan = planOrganization(
      org([], {
        organizationRules: [orgRule],
        organizationDraft: [rule({ ...orgRule, name: "edited" })],
      }),
    );
    expect(plan.refusals).toEqual([
      {
        reason: "not supported yet: an organization rule naming an agent",
        ids: ["o1"],
      },
      { reason: "refused: unpublished draft", ids: ["org"] },
    ]);
  });

  it("never plans a rewrite of an organization rule: every rewrite is a workspace's own rule, whatever the organization's rules name", () => {
    const wsRule = rule({
      id: "c1",
      source: "custom",
      action: "block",
      identities: [...named("a"), ...named("b")],
    });
    const orgRule = (id: string, identities: MoveRule["identities"]) =>
      rule({
        id,
        scope: "organization",
        workspaceId: null,
        source: "custom",
        identities,
      });
    const organizations = [
      // No organization rule at all.
      [],
      // One for everyone, one naming an agent that does not move.
      [orgRule("o-all", []), orgRule("o-other", named("zz"))],
      // One naming a moved agent, alone and beside an agent that stays.
      [orgRule("o-a", named("a"))],
      [orgRule("o-mixed", [...named("a"), ...named("zz")])],
      // A rule that is off.
      [{ ...orgRule("o-off", named("b")), enabled: false }],
    ];
    const seen: string[] = [];
    for (const organizationRules of organizations) {
      const plan = planOrganization(org([wsRule], { organizationRules }));
      const organizationIds = new Set(organizationRules.map((r) => r.id));
      for (const r of plan.rewrites) {
        expect(r.scope).toBe("workspace");
        expect(r.workspaceId).toBe("ws");
        expect(organizationIds.has(r.ruleId)).toBe(false);
      }
      seen.push(
        `${plan.rewrites.map((r) => r.ruleId).join(",")}|${plan.refusals.map((r) => r.ids.join(",")).join(";")}`,
      );
    }
    // Not vacuous: the workspace's rule is rewritten where nothing
    // refuses, and each organization rule naming a moved agent refuses.
    // Where the rule sets one agent apart, the workspace would be split,
    // and the split check names that agent as well.
    expect(seen).toEqual(["c1|", "c1|", "|o-a;a", "|o-mixed;a", "|o-off"]);
  });

  describe("a live organization rule that names a moved agent", () => {
    // The gateway reads the live rows. An agent given its profile row is
    // no longer matched by a rule naming the agent itself, so a live block
    // would stop applying to it, whatever the draft says.
    const NAMING = "not supported yet: an organization rule naming an agent";
    const block = (id: string, agentIds: string[], over = {}) =>
      rule({
        id,
        scope: "organization",
        workspaceId: null,
        source: "custom",
        action: "block",
        identities: agentIds.flatMap(named),
        targets: [netTarget("api.example.com")],
        ...over,
      });
    const refusalsOf = (
      organizationRules: MoveRule[],
      organizationDraft: MoveRule[],
    ) => {
      const plan = planOrganization(
        org([], { organizationRules, organizationDraft }),
      );
      // A refused organization plans nothing at all.
      if (plan.refusals.length > 0) {
        expect([plan.moves, plan.attaches, plan.rewrites]).toEqual([
          [],
          [],
          [],
        ]);
      }
      return plan.refusals;
    };
    const DRAFT_DIFFERS = {
      reason: "refused: unpublished draft",
      ids: ["org"],
    };

    it("refuses when the draft no longer holds the rule", () => {
      expect(refusalsOf([block("o1", ["a", "b"])], [])).toEqual([
        { reason: NAMING, ids: ["o1"] },
        DRAFT_DIFFERS,
      ]);
    });

    it("refuses when the draft's copy names another agent", () => {
      expect(
        refusalsOf([block("o1", ["a", "b"])], [block("o1-draft", ["zz"])]),
      ).toEqual([{ reason: NAMING, ids: ["o1"] }, DRAFT_DIFFERS]);
    });

    it("refuses a live rule that is off: turned on later it would name agents it no longer matches", () => {
      expect(
        refusalsOf([block("o1", ["a"], { enabled: false })], []),
      ).toContainEqual({ reason: NAMING, ids: ["o1"] });
    });

    it("names the live row and the draft row, sorted, when both name the agent", () => {
      expect(
        refusalsOf([block("o1-live", ["a", "b"])], [block("o1-draft", ["a"])]),
      ).toContainEqual({ reason: NAMING, ids: ["o1-draft", "o1-live"] });
    });

    it("still refuses when only the draft names the agent", () => {
      expect(refusalsOf([], [block("o1", ["a", "b"])])).toEqual([
        { reason: NAMING, ids: ["o1"] },
        DRAFT_DIFFERS,
      ]);
    });

    it("refuses when the rule names one agent of two, and the split check sees that agent change too", () => {
      // The rule sets a apart from b, so the workspace would be split.
      // The move never changes an organization rule, so after the move the
      // rule would match no one: the replay of the plan must show it.
      expect(refusalsOf([block("o1", ["a"])], [])).toEqual([
        { reason: NAMING, ids: ["o1"] },
        {
          reason: "refused: the split would change what an agent may do",
          ids: ["a"],
        },
        DRAFT_DIFFERS,
      ]);
    });

    it("does not refuse a live rule naming only an agent the move does not touch", () => {
      expect(refusalsOf([block("o1", ["zz"])], [block("o1", ["zz"])])).toEqual(
        [],
      );
    });
  });

  it("refuses a rule after a grant, an unpublished draft, organization credentials and a borrowed key", () => {
    const g = rule({
      id: "g",
      priority: 1,
      identities: named("a"),
      targets: [netTarget("api.example")],
    });
    const g2 = rule({
      id: "g2",
      priority: 1,
      identities: named("b"),
      targets: [netTarget("api.example")],
    });
    const late = rule({
      id: "late",
      priority: 5,
      source: "custom",
      action: "block",
      targets: [netTarget("api.example")],
    });
    expect(
      planOrganization(org([g, g2, late])).refusals.map((r) => r.reason),
    ).toEqual(["refused: rules after a grant"]);

    const input = org([g, g2]);
    const ws = input.workspaces[0];
    if (!ws) throw new Error("seed");
    ws.draft = [rule({ ...g, name: "edited" }), g2];
    ws.borrowedFromElsewhere = ["c9"];
    expect(
      planOrganization({ ...input, organizationItems: [ORG_SECRET] }).refusals,
    ).toEqual([
      { reason: "not supported yet: borrowed key", ids: ["c9"] },
      { reason: "not supported yet: organization credentials", ids: ["s1"] },
      { reason: "refused: unpublished draft", ids: ["ws"] },
    ]);
  });

  it("never plans a workspace that is a vault already", () => {
    const plan = planOrganization(
      org([], { linkedWorkspaceIds: ["v2"], workspaces: [] }),
    );
    expect(plan).toEqual({
      organizationId: "org",
      skippedWorkspaceIds: ["v2"],
      moves: [],
      attaches: [],
      rewrites: [],
      unlinkedOrganizationItemIds: [],
      unusedOrganizationItemIds: [],
      refusals: [],
    });
  });
});

describe("a workspace whose agents fall into several groups", () => {
  const itemTarget = (
    over: Pick<MoveTarget, "kind"> & Partial<MoveTarget>,
  ): MoveTarget => ({
    ...netTarget("unused.example"),
    hostPattern: null,
    ...over,
  });
  const secret = (secretId: string) => itemTarget({ kind: "secret", secretId });
  const connection = (appConnectionId: string) =>
    itemTarget({ kind: "connection", appConnectionId });
  const grant = (id: string, agentId: string, targets: MoveTarget[] = []) =>
    rule({ id, identities: named(agentId), targets });
  const custom = (over: Partial<MoveRule> & { id: string }) =>
    rule({ source: "custom", action: "block", priority: 0, ...over });
  /** Three agents, oldest first: a, b, c. */
  const three = (
    rules: MoveRule[],
    over: Partial<OrganizationInput["workspaces"][number]> = {},
    orgOver: Partial<OrganizationInput> = {},
  ): OrganizationInput => {
    const input = org(rules, orgOver);
    const ws = input.workspaces[0];
    if (!ws) throw new Error("seed");
    Object.assign(ws, {
      agents: [agent("a", 1), agent("b", 2), agent("c", 3)],
      items: [
        { id: "s1", kind: "secret", tiedToWorkspace: false },
        { id: "s2", kind: "secret", tiedToWorkspace: false },
        { id: "c1", kind: "app_connection", tiedToWorkspace: false },
      ],
      apiKeyIds: ["k2", "k1"],
      ...over,
    });
    return input;
  };
  const only = (plan: ReturnType<typeof planOrganization>) => {
    const move = plan.moves[0];
    if (!move) throw new Error(`refused: ${JSON.stringify(plan.refusals)}`);
    return move;
  };

  it("keeps the biggest group in the workspace and gives the other a new vault", () => {
    const move = only(
      planOrganization(
        three([
          grant("ga", "a", [netTarget("x.example")]),
          grant("gb", "b", [netTarget("x.example")]),
          grant("gc", "c", [netTarget("y.example")]),
          rule({ id: "gc-off", identities: named("c"), enabled: false }),
        ]),
      ),
    );
    expect(move.agentIds).toEqual(["a", "b"]);
    expect(move.representativeId).toBe("a");
    expect(move.permissions.map((p) => p.fromRuleId)).toEqual(["ga"]);
    // The kept vault turns off only the grants of the agents that stay.
    expect(move.grantRuleIds).toEqual(["ga", "gb"]);
    expect(move.apiKeyIds).toEqual(["k1", "k2"]);
    expect(move.splits).toHaveLength(1);
    expect(move.splits[0]).toMatchObject({
      workspaceId: "ws",
      number: 2,
      ref: "ws#2",
      name: "agent c",
      agentIds: ["c"],
      representativeId: "c",
      // Every grant row of the group goes with it, on or off.
      grantRuleIds: ["gc", "gc-off"],
      enabledGrantRuleIds: ["gc"],
    });
    expect(move.splits[0]?.permissions.map((p) => p.fromRuleId)).toEqual([
      "gc",
    ]);
  });

  it("on a tie the group with the oldest agent keeps the workspace", () => {
    const move = only(
      planOrganization(org([grant("gb", "b", [netTarget("y.example")])])),
    );
    expect(move.agentIds).toEqual(["a"]);
    expect(move.splits.map((s) => s.agentIds)).toEqual([["b"]]);
  });

  it("a bigger group keeps the workspace even when the oldest agent is not in it", () => {
    const move = only(
      planOrganization(
        three([
          grant("gb", "b", [netTarget("x.example")]),
          grant("gc", "c", [netTarget("x.example")]),
        ]),
      ),
    );
    expect(move.agentIds).toEqual(["b", "c"]);
    expect(move.representativeId).toBe("b");
    expect(move.splits.map((s) => [s.number, s.agentIds])).toEqual([
      [2, ["a"]],
    ]);
  });

  it("numbers three groups by their oldest agent", () => {
    const move = only(
      planOrganization(
        three([
          grant("gb", "b", [netTarget("x.example")]),
          grant("gc", "c", [netTarget("y.example")]),
        ]),
      ),
    );
    expect(move.agentIds).toEqual(["a"]);
    expect(move.splits.map((s) => [s.ref, s.agentIds])).toEqual([
      ["ws#2", ["b"]],
      ["ws#3", ["c"]],
    ]);
  });

  it("names a new vault after its one agent, else after the workspace, never as a name in use", () => {
    const rules = [
      grant("gb", "b", [netTarget("x.example")]),
      grant("gc", "c", [netTarget("y.example")]),
    ];
    const names = (
      agents: MoveAgent[],
      workspaceNames: string[],
      name: string | null = "Team",
    ) =>
      only(
        planOrganization(three(rules, { agents, name }, { workspaceNames })),
      ).splits.map((s) => s.name);
    // An agent's name too short to be a vault's: the workspace and a number.
    expect(
      names(
        [agent("a", 1), agent("b", 2, "x"), agent("c", 3, "---")],
        ["Team"],
      ),
    ).toEqual(["Team 2", "Team 3"]);
    // Names in use, compared without case: numbered until free.
    expect(
      names(
        [agent("a", 1), agent("b", 2, "Bot"), agent("c", 3, "x")],
        ["Team", "bot", "Bot 2", "team 3"],
      ),
    ).toEqual(["Bot 3", "Team 4"]);
    // Two new vaults never share a name.
    expect(
      names([agent("a", 1), agent("b", 2, "Bot"), agent("c", 3, "Bot")], []),
    ).toEqual(["Bot", "Bot 2"]);
    // Cut before the number, so the number always shows, within 50.
    const long = "n".repeat(50);
    const [first, second] = names(
      [agent("a", 1), agent("b", 2, long), agent("c", 3, long)],
      [],
    );
    expect(first).toBe(long);
    expect(second).toBe(`${"n".repeat(48)} 2`);
    // A workspace with no usable name.
    expect(
      names([agent("a", 1), agent("b", 2, "x"), agent("c", 3, "x")], [], null),
    ).toEqual(["Vault 2", "Vault 3"]);
  });

  it("a group of several agents is named after the workspace", () => {
    const input = three([
      grant("gb", "b", [netTarget("x.example")]),
      grant("gc", "c", [netTarget("x.example")]),
      grant("gd", "d", [netTarget("x.example")]),
      grant("ga", "a", [netTarget("y.example")]),
      grant("ge", "e", [netTarget("y.example")]),
    ]);
    const ws = input.workspaces[0];
    if (!ws) throw new Error("seed");
    ws.agents = ["a", "b", "c", "d", "e"].map((id, i) => agent(id, i + 1));
    const move = only(planOrganization(input));
    expect(move.agentIds).toEqual(["b", "c", "d"]);
    expect(move.splits.map((s) => [s.name, s.agentIds])).toEqual([
      ["Team 2", ["a", "e"]],
    ]);
  });

  it("moves an item only one new group uses, and leaves the rest in the kept vault", () => {
    const move = only(
      planOrganization(
        three([
          // s1: the kept group's. s2 and c1: c's alone. A grant that is
          // off counts as use.
          grant("ga", "a", [secret("s1")]),
          grant("gb", "b", [secret("s1")]),
          grant("gc", "c", [secret("s2")]),
          rule({
            id: "gc-off",
            identities: named("c"),
            targets: [connection("c1")],
            enabled: false,
          }),
        ]),
      ),
    );
    expect(move.splits[0]?.secretIds).toEqual(["s2"]);
    expect(move.splits[0]?.connectionIds).toEqual(["c1"]);
  });

  it("an item no rule names stays in the kept vault", () => {
    const move = only(
      planOrganization(three([grant("gc", "c", [netTarget("y.example")])])),
    );
    expect(move.splits[0]?.secretIds).toEqual([]);
    expect(move.splits[0]?.connectionIds).toEqual([]);
  });

  it("merges into one vault a workspace whose item the agents of several groups use", () => {
    const plan = planOrganization(
      three([
        grant("ga", "a", [secret("s1")]),
        grant("gb", "b", [secret("s1")]),
        grant("gc", "c", [secret("s1"), connection("c1")]),
        // Off, and still a use: turned on later it would need the item.
        rule({
          id: "ga-off",
          identities: named("a"),
          targets: [connection("c1")],
          enabled: false,
        }),
      ]),
    );
    expect(plan.refusals).toEqual([]);
    const move = only(plan);
    expect(move.merged).toBe(true);
    expect(move.agentIds).toEqual(["a", "b", "c"]);
    expect(move.splits).toEqual([]);
    expect(move.grantRuleIds).toEqual(["ga", "gb", "gc"]);
  });

  it("still refuses when another reason stands beside the split's, and links nothing", () => {
    const shared = [
      grant("ga", "a", [secret("s1")]),
      grant("gb", "b", [secret("s1")]),
      grant("gc", "c", [secret("s1"), connection("c1")]),
    ];
    const draftOnly = three(shared);
    const ws = draftOnly.workspaces[0];
    if (!ws) throw new Error("seed");
    ws.draft = [...shared, grant("gd", "a", [connection("c1")])];
    const plan = planOrganization(draftOnly);
    expect(plan.moves).toEqual([]);
    expect(plan.refusals.map((r) => r.reason)).toContain(
      "refused: unpublished draft",
    );
    expect(plan.refusals.map((r) => r.reason)).toContain(
      "not supported yet: an item used by several groups",
    );
  });

  it("a vault an earlier run linked unsplit is planned as any vault with old agents: they are attached", () => {
    const input = org([], {
      workspaces: [],
      vaultsWithRowless: [
        {
          vaultId: "ws",
          profileId: "p",
          agentIds: ["a", "b", "c"],
          draft: [],
          published: [],
          borrowedFromElsewhere: [],
        },
      ],
    });
    const plan = planOrganization(input);
    expect(plan.refusals).toEqual([]);
    expect(plan.attaches.map((a) => a.agentIds)).toEqual([["a", "b", "c"]]);
  });

  describe("an item the agents of several groups use, in a build that can give a vault an item where it is", () => {
    const LINKS = {
      linksOrganizationItems: true,
      promotesWorkspaceItems: true,
    };
    // a and b use s1, c uses s1 and c1: two groups, both use s1.
    const rules = () => [
      grant("ga", "a", [secret("s1")]),
      grant("gb", "b", [secret("s1")]),
      grant("gc", "c", [secret("s1"), connection("c1")]),
    ];

    it("becomes the organization's, each vault that uses it is given it, and an item one group uses still moves", () => {
      const plan = planOrganization(three(rules()), LINKS);
      expect(plan.refusals).toEqual([]);
      const move = only(plan);
      expect(move.scopeChanges).toEqual([{ id: "s1", kind: "secret" }]);
      expect(move.agentIds).toEqual(["a", "b"]);
      expect(move.sharedItemIds).toEqual(["s1"]);
      expect(move.splits.map((s) => s.sharedItemIds)).toEqual([["s1"]]);
      // The item only the new vault's agent uses goes with it, as before,
      // and the item that becomes the organization's does not.
      expect(move.splits.map((s) => s.connectionIds)).toEqual([["c1"]]);
      expect(move.splits.map((s) => s.secretIds)).toEqual([[]]);
      // An item of the workspace that no agent uses is given to no vault.
      expect(JSON.stringify(plan)).not.toContain("s2");
    });

    it("is given only to the groups that use it", () => {
      const input = three([
        grant("ga", "a", [secret("s1")]),
        grant("gb", "b", [secret("s1"), netTarget("b.example")]),
        grant("gc", "c", [netTarget("c.example")]),
      ]);
      const move = only(planOrganization(input, LINKS));
      expect(move.scopeChanges).toEqual([{ id: "s1", kind: "secret" }]);
      const given = [
        [move.agentIds, move.sharedItemIds],
        ...move.splits.map((s) => [s.agentIds, s.sharedItemIds]),
      ];
      expect(given).toContainEqual([["a"], ["s1"]]);
      expect(given).toContainEqual([["b"], ["s1"]]);
      expect(given).toContainEqual([["c"], []]);
    });

    it("a connection becomes the organization's under its own kind", () => {
      const move = only(
        planOrganization(
          three([
            grant("ga", "a", [connection("c1")]),
            grant("gb", "b", [connection("c1")]),
            grant("gc", "c", [connection("c1"), netTarget("c.example")]),
          ]),
          LINKS,
        ),
      );
      expect(move.scopeChanges).toEqual([{ id: "c1", kind: "app_connection" }]);
    });

    it("the same input in a build that cannot is merged into one vault, and plans no change", () => {
      for (const plan of [
        planOrganization(three(rules())),
        planOrganization(three(rules()), { linksOrganizationItems: false }),
      ]) {
        expect(plan.refusals).toEqual([]);
        expect(only(plan).merged).toBe(true);
        expect(only(plan).scopeChanges).toEqual([]);
      }
    });

    it("a build that gives vaults the organization's items, not asked to make a workspace's item the organization's, merges it and changes no item", () => {
      for (const options of [
        { linksOrganizationItems: true },
        { linksOrganizationItems: true, promotesWorkspaceItems: false },
      ]) {
        const plan = planOrganization(three(rules()), options);
        expect(plan.refusals).toEqual([]);
        expect(only(plan).merged).toBe(true);
        expect(only(plan).scopeChanges).toEqual([]);
      }
    });

    it("making a workspace's item the organization's needs the organization's items given too", () => {
      const plan = planOrganization(three(rules()), {
        linksOrganizationItems: false,
        promotesWorkspaceItems: true,
      });
      expect(only(plan).merged).toBe(true);
    });

    it("a workspace that stays one vault has no change", () => {
      const move = only(
        planOrganization(
          three([
            grant("ga", "a", [secret("s1")]),
            grant("gb", "b", [secret("s1")]),
            grant("gc", "c", [secret("s1")]),
          ]),
          LINKS,
        ),
      );
      expect(move.splits).toEqual([]);
      expect(move.scopeChanges).toEqual([]);
      expect(move.sharedItemIds).toEqual([]);
    });

    it("an item that works only in its workspace merges the workspace", () => {
      const plan = planOrganization(
        three(rules(), {
          items: [
            { id: "s1", kind: "secret", tiedToWorkspace: true },
            { id: "c1", kind: "app_connection", tiedToWorkspace: false },
          ],
        }),
        LINKS,
      );
      expect(plan.refusals).toEqual([]);
      expect(only(plan).merged).toBe(true);
    });

    it("the plan's text changes when the vaults given the item do", () => {
      const one = planOrganization(three(rules()), LINKS);
      const other = planOrganization(
        three([
          grant("ga", "a", [secret("s1")]),
          grant("gb", "b", [secret("s1")]),
          grant("gc", "c", [connection("c1")]),
        ]),
        LINKS,
      );
      expect(only(other).scopeChanges).toEqual([]);
      expect(planFingerprint(one)).not.toBe(planFingerprint(other));
    });

    /** A second workspace, or a vault with an agent that has no profile
     * row, whose rule names `s1` of the first workspace. */
    const elsewhereRule = () =>
      rule({ id: "far", identities: named("z"), targets: [secret("s1")] });

    /** A second workspace of the organization, holding `rules`. */
    const withSecond = (
      draft: MoveRule[],
      published: MoveRule[] = draft,
    ): OrganizationInput => {
      const input = three(rules());
      const first = input.workspaces[0];
      if (!first) throw new Error("seed");
      input.workspaces.push({
        ...first,
        id: "ws-2",
        name: "Other",
        agents: [agent("z", 9)],
        draft,
        published,
        items: [],
        apiKeyIds: [],
      });
      input.workspaceNames.push("Other");
      return input;
    };
    const OUTSIDE =
      "not supported yet: a rule outside its vault naming an item that would become the organization's";
    const EVERY = "not supported yet: a grant on every organization credential";
    /** The two refusals an item that becomes the organization's adds.
     * Other reasons the same input has are not this check's. */
    const reasons = (input: OrganizationInput) =>
      planOrganization(input, LINKS)
        .refusals.filter((r) => r.reason === OUTSIDE || r.reason === EVERY)
        .map((r) => [r.reason, r.ids]);

    it("a rule elsewhere refuses whether it is only in the draft or only live, and by its kind", () => {
      expect(reasons(withSecond([elsewhereRule()], []))).toEqual([
        [OUTSIDE, ["far"]],
      ]);
      expect(reasons(withSecond([], [elsewhereRule()]))).toEqual([
        [OUTSIDE, ["far"]],
      ]);
      // A connection with the secret's id is another item.
      const otherKind = { ...elsewhereRule(), targets: [connection("s1")] };
      expect(reasons(withSecond([otherKind]))).toEqual([]);
    });

    it("a rule of a vault with an agent that has no profile row refuses the same way", () => {
      const vault = (published: MoveRule[], draft = published) => ({
        ...three(rules()),
        vaultsWithRowless: [
          {
            vaultId: "v",
            profileId: "p",
            agentIds: [],
            draft,
            published,
            borrowedFromElsewhere: [],
          },
        ],
      });
      const far = { ...elsewhereRule(), workspaceId: "v" };
      expect(reasons(vault([far]))).toContainEqual([OUTSIDE, ["far"]]);
      expect(reasons(vault([], [far]))).toContainEqual([OUTSIDE, ["far"]]);
      // Only live, no longer in the draft.
      expect(reasons(vault([far], []))).toContainEqual([OUTSIDE, ["far"]]);
      const every = rule({
        id: "every",
        workspaceId: "v",
        identities: named("z"),
        targets: [itemTarget({ kind: "secret", secretScope: "organization" })],
      });
      expect(reasons(vault([every]))).toContainEqual([EVERY, ["every"]]);
    });

    it("a rule of a vault whose agents all have their profile row refuses the same way", () => {
      const vault = (published: MoveRule[], draft = published) => ({
        ...three(rules()),
        settledVaults: [{ vaultId: "v", draft, published }],
      });
      // The same input with no such rule plans the change.
      expect(planOrganization(vault([]), LINKS).refusals).toEqual([]);
      const far = { ...elsewhereRule(), workspaceId: "v" };
      const refused = planOrganization(vault([far]), LINKS);
      expect(refused.moves).toEqual([]);
      expect(refused.refusals).toEqual([{ reason: OUTSIDE, ids: ["far"] }]);
      // Only in the draft, and only live.
      expect(reasons(vault([], [far]))).toEqual([[OUTSIDE, ["far"]]]);
      expect(reasons(vault([far], []))).toEqual([[OUTSIDE, ["far"]]]);
      // Off, it is refused all the same.
      expect(reasons(vault([{ ...far, enabled: false }]))).toEqual([
        [OUTSIDE, ["far"]],
      ]);
      // A rule there naming another id, or a connection with the secret's
      // id, does not refuse.
      expect(reasons(vault([{ ...far, targets: [secret("s9")] }]))).toEqual([]);
      expect(reasons(vault([{ ...far, targets: [connection("s1")] }]))).toEqual(
        [],
      );
      // A live rule there on every item of the organization's level.
      const every = rule({
        id: "every",
        workspaceId: "v",
        identities: [
          { agentId: null, userId: "u1", groupId: null, profileId: null },
        ],
        targets: [itemTarget({ kind: "secret", secretScope: "organization" })],
      });
      expect(reasons(vault([every]))).toEqual([[EVERY, ["every"]]]);
      // Only in the draft it gives nothing today, and neither does one
      // that names only the vault's profile.
      expect(reasons(vault([], [every]))).toEqual([]);
      const onProfile = {
        ...every,
        identities: [
          { agentId: null, userId: null, groupId: null, profileId: "p" },
        ],
      };
      expect(reasons(vault([onProfile]))).toEqual([]);
    });

    it("a rule on every item of the organization's level: which ones refuse, and once", () => {
      const every = (over: Partial<MoveRule> = {}) =>
        rule({
          id: "every",
          identities: named("z"),
          targets: [
            itemTarget({ kind: "secret", secretScope: "organization" }),
          ],
          ...over,
        });
      expect(reasons(withSecond([every()]))).toEqual([[EVERY, ["every"]]]);
      // Every connection of the level, the same.
      expect(
        reasons(
          withSecond([
            every({
              targets: [
                itemTarget({
                  kind: "app",
                  appProvider: "gmail",
                  appConnectionScope: "organization",
                }),
              ],
            }),
          ]),
        ),
      ).toEqual([[EVERY, ["every"]]]);
      // One that is off gives nothing today.
      expect(reasons(withSecond([every({ enabled: false })]))).toEqual([]);
      // One that does not allow gives nothing either.
      expect(reasons(withSecond([every({ action: "block" })]))).toEqual([]);
      // One that names only a vault's profile gives nothing at this level.
      expect(
        reasons(
          withSecond([
            every({
              identities: [
                { agentId: null, userId: null, groupId: null, profileId: "p" },
              ],
            }),
          ]),
        ),
      ).toEqual([]);
      // Every item of the workspace's own level is not about it.
      expect(
        reasons(
          withSecond([
            every({
              targets: [
                itemTarget({ kind: "secret", secretScope: "workspace" }),
              ],
            }),
          ]),
        ),
      ).toEqual([]);
      // A rule of the organization itself is refused as it was before,
      // and no change is planned.
      const ofOrganization = planOrganization(
        {
          ...three(rules()),
          organizationRules: [every({ scope: "organization" })],
          organizationDraft: [every({ scope: "organization" })],
        },
        LINKS,
      );
      expect(ofOrganization.moves).toEqual([]);
      expect(ofOrganization.refusals).toContainEqual({
        reason:
          "not supported yet: a split with a rule on every item of a level",
        ids: ["every"],
      });
      // An organization with no such item is not refused for it: the
      // rule gives nothing today and nothing after.
      const oneVault = withSecond([every()]);
      const kept = oneVault.workspaces[0];
      if (!kept) throw new Error("seed");
      const same = ["a", "b", "c"].map((id) =>
        grant(`g${id}`, id, [secret("s1")]),
      );
      kept.draft = same;
      kept.published = same;
      expect(planOrganization(oneVault, LINKS).refusals).toEqual([]);
      // An organization that holds items already is refused for it once.
      const holding = withSecond([every()]);
      holding.organizationItems = [
        { id: "os1", kind: "secret", storedInline: true },
      ];
      expect(reasons(holding)).toEqual([[EVERY, ["every"]]]);
    });

    it("a rule outside the item's workspace that names it refuses the organization", () => {
      const input = three(rules());
      const first = input.workspaces[0];
      if (!first) throw new Error("seed");
      input.workspaces.push({
        ...first,
        id: "ws-2",
        name: "Other",
        agents: [agent("z", 9)],
        draft: [elsewhereRule()],
        published: [elsewhereRule()],
        items: [],
        apiKeyIds: [],
      });
      input.workspaceNames.push("Other");
      const plan = planOrganization(input, LINKS);
      expect(plan.moves).toEqual([]);
      expect(plan.refusals).toEqual([
        {
          reason:
            "not supported yet: a rule outside its vault naming an item that would become the organization's",
          ids: ["far"],
        },
      ]);
      // A rule of the organization that names it, live or only in the
      // draft, is refused as it was before: no change is planned.
      const ofOrganization = rule({
        id: "top",
        scope: "organization",
        identities: [],
        targets: [secret("s1")],
      });
      for (const over of [
        { organizationRules: [ofOrganization] },
        { organizationDraft: [ofOrganization] },
      ]) {
        const refused = planOrganization({ ...three(rules()), ...over }, LINKS);
        expect(refused.moves).toEqual([]);
        expect(refused.refusals).toContainEqual({
          reason:
            "not supported yet: a split with a rule for everyone that names an item",
          ids: ["top"],
        });
      }
      // Off, it is refused all the same: turned on later it would reach
      // the item.
      const off = { ...elsewhereRule(), enabled: false };
      const second = input.workspaces[1];
      if (!second) throw new Error("seed");
      second.draft = [off];
      second.published = [off];
      expect(planOrganization(input, LINKS).refusals.map((r) => r.ids)).toEqual(
        [["far"]],
      );
      // A rule there naming another id does not refuse.
      const unrelated = { ...elsewhereRule(), targets: [secret("s9")] };
      second.draft = [unrelated];
      second.published = [unrelated];
      expect(planOrganization(input, LINKS).refusals).toEqual([]);
    });

    it("a rule on every item of the organization's level refuses the organization", () => {
      const input = three(rules());
      const first = input.workspaces[0];
      if (!first) throw new Error("seed");
      const every = rule({
        id: "every",
        identities: named("z"),
        targets: [itemTarget({ kind: "secret", secretScope: "organization" })],
      });
      input.workspaces.push({
        ...first,
        id: "ws-2",
        name: "Other",
        agents: [agent("z", 9)],
        draft: [every],
        published: [every],
        items: [],
        apiKeyIds: [],
      });
      input.workspaceNames.push("Other");
      expect(planOrganization(input, LINKS).refusals).toEqual([
        {
          reason: "not supported yet: a grant on every organization credential",
          ids: ["every"],
        },
      ]);
    });
  });

  it("merges a workspace whose item would move but works only in its workspace", () => {
    const rules = [grant("gc", "c", [secret("s1"), connection("c1")])];
    const tied = (ids: string[]) =>
      planOrganization(
        three(rules, {
          items: [
            { id: "s1", kind: "secret", tiedToWorkspace: ids.includes("s1") },
            {
              id: "c1",
              kind: "app_connection",
              tiedToWorkspace: ids.includes("c1"),
            },
          ],
        }),
      );
    expect(only(tied([])).merged).toBe(false);
    expect(tied(["s1", "c1"]).refusals).toEqual([]);
    expect(only(tied(["s1", "c1"])).merged).toBe(true);
    // The same item used only by the group that stays is not moved, so
    // it is not refused.
    expect(
      planOrganization(
        three(
          [grant("ga", "a", [secret("s1")]), grant("gb", "b", [secret("s1")])],
          { items: [{ id: "s1", kind: "secret", tiedToWorkspace: true }] },
        ),
      ).refusals,
    ).toEqual([]);
  });

  it("refuses a split while a rule at either level names a user or a group", () => {
    const split = grant("gc", "c", [netTarget("y.example")]);
    const user = [
      { agentId: null, userId: "u", groupId: null, profileId: null },
    ];
    const group = [
      { agentId: null, userId: null, groupId: "g", profileId: null },
    ];
    const reason =
      "not supported yet: a split with a rule naming a user or a group";
    expect(
      planOrganization(
        three([split, custom({ id: "u1", identities: user, enabled: false })]),
      ).refusals,
    ).toEqual([{ reason, ids: ["u1"] }]);
    const orgRule = custom({
      id: "o1",
      scope: "organization",
      workspaceId: null,
      identities: group,
    });
    expect(
      planOrganization(three([split], {}, { organizationRules: [orgRule] }))
        .refusals,
    ).toEqual([{ reason, ids: ["o1"] }]);
    // With one group there is no new vault, and nothing to refuse.
    expect(
      planOrganization(three([custom({ id: "u1", identities: user })]))
        .refusals,
    ).toEqual([]);
  });

  it("refuses a split while a rule is on every item of a level", () => {
    const split = grant("gc", "c", [netTarget("y.example")]);
    const reason =
      "not supported yet: a split with a rule on every item of a level";
    expect(
      planOrganization(
        three([
          split,
          custom({
            id: "l1",
            action: "allow",
            targets: [itemTarget({ kind: "secret", secretScope: "workspace" })],
          }),
          custom({
            id: "l2",
            action: "allow",
            targets: [
              itemTarget({
                kind: "app",
                appProvider: "gmail",
                appConnectionScope: "workspace",
              }),
            ],
          }),
        ]),
      ).refusals,
    ).toEqual([{ reason, ids: ["l1", "l2"] }]);
  });

  it("refuses a split while a rule names an item and no agent of the workspace", () => {
    const plan = planOrganization(
      three([
        grant("gc", "c", [secret("s2")]),
        custom({ id: "e1", targets: [secret("s2")] }),
      ]),
    );
    expect(plan.refusals).toEqual([
      {
        reason:
          "not supported yet: a split with a rule for everyone that names an item",
        ids: ["e1"],
      },
    ]);
  });

  it("refuses a split while a draft grant, on or off, does not name one agent", () => {
    const plan = planOrganization(
      three([
        grant("gc", "c", [netTarget("y.example")]),
        rule({
          id: "two",
          identities: [...named("a"), ...named("c")],
          enabled: false,
        }),
      ]),
    );
    expect(plan.refusals).toEqual([
      { reason: "malformed: grant not naming one agent", ids: ["two"] },
    ]);
  });

  it("copies the workspace's other rules to each new vault they reach", () => {
    const rules = [
      rule({ id: "d", source: "default", isDefault: true, priority: 0 }),
      custom({ id: "all", targets: [netTarget("blocked.example")] }),
      custom({ id: "all-off", priority: 0, enabled: false }),
      custom({
        id: "only-c",
        identities: named("c"),
        targets: [netTarget("c.example")],
      }),
      custom({
        id: "a-and-c",
        identities: [...named("a"), ...named("c")],
        targets: [netTarget("ac.example")],
      }),
      custom({
        id: "only-a",
        identities: named("a"),
        targets: [netTarget("a.example")],
      }),
      // b differs from a and from c, so there are three groups.
      grant("gb", "b", [netTarget("b.example")]),
    ];
    const plan = planOrganization(three(rules));
    const move = only(plan);
    expect(move.agentIds).toEqual(["a"]);
    const copies = (ref: string) =>
      move.splits
        .find((s) => s.ref === ref)
        ?.ruleCopies.map((c) => [c.fromRuleId, c.named]);
    // b: only the rules for everyone, in the workspace's order.
    expect(copies("ws#2")).toEqual([
      ["all", false],
      ["all-off", false],
      ["d", false],
    ]);
    // c: those, and each rule naming c, which names c's vault alone.
    expect(copies("ws#3")).toEqual([
      ["a-and-c", true],
      ["all", false],
      ["all-off", false],
      ["d", false],
      ["only-c", true],
    ]);
    // A rule naming none of the agents that stay goes from the workspace.
    expect(move.movedRuleIds).toEqual(["only-c"]);
    // What stays is rewritten to the kept vault alone, never to no one.
    expect(plan.rewrites).toEqual([
      {
        ruleId: "a-and-c",
        scope: "workspace",
        workspaceId: "ws",
        agentIds: ["a", "c"],
        vaultIds: ["ws"],
        enabled: true,
      },
      {
        ruleId: "only-a",
        scope: "workspace",
        workspaceId: "ws",
        agentIds: ["a"],
        vaultIds: ["ws"],
        enabled: true,
      },
    ]);
    for (const r of plan.rewrites) expect(r.vaultIds).not.toEqual([]);
  });

  it("copies rules that share a priority in the order they are live, not in the order of the draft's ids", () => {
    const gc = grant("gc", "c", [netTarget("y.example")]);
    const tied = (id: string, logicalId: string, host: string) =>
      custom({ id, logicalId, targets: [netTarget(host)] });
    // The draft's ids sort one way, the live rows' ids the other.
    const draft = [
      tied("z", "L1", "one.example"),
      tied("a", "L2", "two.example"),
    ];
    const published = [
      tied("p1", "L1", "one.example"),
      tied("p2", "L2", "two.example"),
    ];
    const plan = planOrganization(
      three([...draft, gc], { published: [...published, gc] }),
    );
    expect(plan.refusals).toEqual([]);
    expect(only(plan).splits[0]?.ruleCopies.map((c) => c.fromRuleId)).toEqual([
      "z",
      "a",
    ]);
  });

  it("an organization rule naming an agent that moves to a new vault refuses the organization", () => {
    const orgRule = custom({
      id: "o1",
      scope: "organization",
      workspaceId: null,
      identities: [...named("a"), ...named("c")],
      targets: [netTarget("o.example")],
    });
    const plan = planOrganization(
      three(
        [grant("gc", "c", [netTarget("y.example")])],
        {},
        { organizationRules: [orgRule] },
      ),
    );
    expect(plan.moves).toEqual([]);
    expect(plan.rewrites).toEqual([]);
    expect(plan.refusals).toEqual([
      {
        reason: "not supported yet: an organization rule naming an agent",
        ids: ["o1"],
      },
      // The rule would stop matching both agents it names.
      {
        reason: "refused: the split would change what an agent may do",
        ids: ["a", "c"],
      },
    ]);
  });

  it("refuses an organization grant that names an agent, by its id, and the split check names the agent that would lose it", () => {
    const orgGrant = rule({
      id: "og",
      scope: "organization",
      workspaceId: null,
      identities: named("c"),
      targets: [netTarget("o.example")],
    });
    const plan = planOrganization(
      three([], {}, { organizationRules: [orgGrant] }),
    );
    expect(plan.moves).toEqual([]);
    expect(plan.refusals).toEqual([
      {
        reason: "not supported yet: an organization rule naming an agent",
        ids: ["og"],
      },
      {
        reason: "refused: the split would change what an agent may do",
        ids: ["c"],
      },
    ]);
    // The same grant where the workspace is not split: the agent would
    // lose it there too, and only the first reason says so.
    expect(
      planOrganization(
        org([], {
          organizationRules: [
            { ...orgGrant, identities: [...named("a"), ...named("b")] },
          ],
        }),
      ).refusals,
    ).toEqual([
      {
        reason: "not supported yet: an organization rule naming an agent",
        ids: ["og"],
      },
    ]);
  });

  it("on a tie the group holding the oldest agent keeps the workspace", () => {
    // a alone, b alone, c alone: three groups of one. a is the oldest.
    const move = only(
      planOrganization(
        three([
          grant("gb", "b", [netTarget("x.example")]),
          grant("gc", "c", [netTarget("y.example")]),
        ]),
      ),
    );
    expect(move.agentIds).toEqual(["a"]);
  });

  it("removes a rule from the kept workspace only when every identity is an agent that left", () => {
    const moved = (rules: MoveRule[]) =>
      only(
        planOrganization(
          three([grant("gb", "b", [netTarget("b.example")]), ...rules]),
        ),
      ).movedRuleIds;
    const block = (id: string, identities: MoveRule["identities"]) =>
      custom({ id, identities, targets: [netTarget(`${id}.example`)] });
    // c left, and so did b: every identity is an agent that left.
    expect(moved([block("r", named("c"))])).toEqual(["r"]);
    expect(moved([block("r", [...named("b"), ...named("c")])])).toEqual(["r"]);
    // a stays: the rule stays, named for the kept vault.
    expect(moved([block("r", [...named("a"), ...named("c")])])).toEqual([]);
    // No identity at all: a rule for everyone is never removed.
    expect(moved([block("r", [])])).toEqual([]);
  });

  it("refuses a split while a workspace rule names an agent of another workspace", () => {
    const plan = planOrganization(
      three([
        grant("gb", "b", [netTarget("b.example")]),
        custom({
          id: "stray",
          identities: [...named("c"), ...named("elsewhere")],
          targets: [netTarget("s.example")],
        }),
      ]),
    );
    expect(plan.moves).toEqual([]);
    expect(plan.refusals).toEqual([
      {
        reason:
          "malformed: a workspace rule naming an agent of another workspace",
        ids: ["stray"],
      },
    ]);
  });

  it("a removed rule needs a copy in every new vault the plan named for it", () => {
    const move = only(
      planOrganization(
        three([
          grant("gb", "b", [netTarget("b.example")]),
          custom({
            id: "r",
            identities: [...named("b"), ...named("c")],
            targets: [netTarget("r.example")],
          }),
        ]),
      ),
    );
    expect(move.movedRuleIds).toEqual(["r"]);
    const copy = (targetId: string) => ({ sourceId: "r", targetId });
    // Two new vaults hold agents the rule named: two copies.
    expect(removedRulesWithoutCopy(move, [copy("x"), copy("y")])).toEqual([]);
    expect(removedRulesWithoutCopy(move, [copy("x")])).toEqual(["r"]);
    expect(removedRulesWithoutCopy(move, [])).toEqual(["r"]);
    // A row of the rule to itself is no copy.
    expect(removedRulesWithoutCopy(move, [copy("x"), copy("r")])).toEqual([
      "r",
    ]);
    // A removed rule the plan names no copy for is never safe to remove.
    expect(
      removedRulesWithoutCopy(
        {
          ...move,
          splits: move.splits.map((s) => ({ ...s, ruleCopies: [] })),
        },
        [copy("x"), copy("y")],
      ),
    ).toEqual(["r"]);
  });

  it("a workspace that stays one vault lists no key and no new vault", () => {
    const move = only(
      planOrganization(
        three([
          grant("ga", "a"),
          grant("gb", "b"),
          grant("gc", "c"),
          custom({ id: "e1", targets: [secret("s1")] }),
        ]),
      ),
    );
    expect(move.splits).toEqual([]);
    expect(move.movedRuleIds).toEqual([]);
    expect(move.apiKeyIds).toEqual([]);
  });

  describe("the replay of the plan on the live rules", () => {
    const rules = [
      custom({ id: "all", targets: [netTarget("blocked.example")] }),
      custom({
        id: "only-c",
        identities: named("c"),
        targets: [netTarget("c.example")],
      }),
      grant("ga", "a", [netTarget("x.example")]),
      grant("gb", "b", [netTarget("x.example")]),
      grant("gc", "c", [netTarget("y.example")]),
    ];
    const replay = (
      change: (move: ReturnType<typeof only>) => ReturnType<typeof only>,
    ) => {
      const input = three(rules);
      const ws = input.workspaces[0];
      if (!ws) throw new Error("seed");
      const move = change(only(planOrganization(input)));
      const vaultOf = new Map([
        ["a", "ws"],
        ["b", "ws"],
        ["c", "ws#2"],
      ]);
      return agentsChangedBySplit(ws, move, [], vaultOf, new Set(["ws#2"]));
    };
    const withSplit = (
      move: ReturnType<typeof only>,
      over: Partial<ReturnType<typeof only>["splits"][number]>,
    ) => ({
      ...move,
      splits: move.splits.map((s) => ({ ...s, ...over })),
    });

    it("finds no agent changed by the plan as planned", () => {
      expect(replay((m) => m)).toEqual([]);
    });

    it("names the agent of a new vault that would lose a block for everyone", () => {
      expect(
        replay((m) =>
          withSplit(m, {
            ruleCopies: [{ fromRuleId: "only-c", named: true }],
          }),
        ),
      ).toEqual(["c"]);
    });

    it("names the agent of a new vault that would lose a rule naming it", () => {
      expect(
        replay((m) =>
          withSplit(m, { ruleCopies: [{ fromRuleId: "all", named: false }] }),
        ),
      ).toEqual(["c"]);
    });

    it("names the agent of a new vault given another group's grants", () => {
      expect(
        replay((m) => withSplit(m, { permissions: m.permissions })),
      ).toEqual(["c"]);
    });

    it("names the agents that stay when a rule naming only the departed stays and names no one", () => {
      expect(replay((m) => ({ ...m, movedRuleIds: [] }))).toEqual(["a", "b"]);
    });

    it("finds no change when a copy names no one in a vault that holds only the agent it named", () => {
      expect(
        replay((m) =>
          withSplit(m, {
            ruleCopies: [
              { fromRuleId: "all", named: false },
              { fromRuleId: "only-c", named: false },
            ],
          }),
        ),
      ).toEqual([]);
    });
  });
});

describe("a rule after a grant, refused only when the order matters", () => {
  const agents = new Set(["a", "b"]);
  const grant = (over: Partial<MoveRule> = {}) =>
    rule({
      id: "g",
      identities: named("a"),
      targets: [netTarget("api.example")],
      ...over,
    });
  const later = (over: Partial<MoveRule> = {}) =>
    rule({
      id: "l",
      priority: 5,
      source: "custom",
      action: "block",
      targets: [netTarget("api.example")],
      ...over,
    });

  it("same identities, same host, a different action: can change", () => {
    expect(reorderCanChange(grant(), later(), agents)).toBe(true);
  });

  it("hosts that cannot meet: cannot change", () => {
    expect(
      reorderCanChange(
        grant(),
        later({ targets: [netTarget("other.example")] }),
        agents,
      ),
    ).toBe(false);
    expect(
      reorderCanChange(
        grant({ targets: [netTarget("*.example.com")] }),
        later({ targets: [netTarget("api.example.org")] }),
        agents,
      ),
    ).toBe(false);
  });

  it("a wildcard that covers the host, or two wildcards: can change", () => {
    expect(
      reorderCanChange(
        grant({ targets: [netTarget("*.example")] }),
        later(),
        agents,
      ),
    ).toBe(true);
    // The wildcard on the later rule, the literal on the grant.
    expect(
      reorderCanChange(
        grant(),
        later({ targets: [netTarget("*.example")] }),
        agents,
      ),
    ).toBe(true);
    expect(
      reorderCanChange(
        grant(),
        later({ targets: [netTarget("*.other")] }),
        agents,
      ),
    ).toBe(false);
    expect(
      reorderCanChange(
        grant({ targets: [netTarget("*.a.example")] }),
        later({ targets: [netTarget("b.*")] }),
        agents,
      ),
    ).toBe(true);
  });

  it("host case does not separate them", () => {
    expect(
      reorderCanChange(
        grant(),
        later({ targets: [netTarget("API.Example")] }),
        agents,
      ),
    ).toBe(true);
  });

  it("two different connections: cannot change; the same one: can", () => {
    const conn = (id: string) => ({
      ...netTarget("x"),
      kind: "connection",
      hostPattern: null,
      appConnectionId: id,
    });
    expect(
      reorderCanChange(
        grant({ targets: [conn("c1")] }),
        later({ targets: [conn("c2")] }),
        agents,
      ),
    ).toBe(false);
    expect(
      reorderCanChange(
        grant({ targets: [conn("c1")] }),
        later({ targets: [conn("c1")] }),
        agents,
      ),
    ).toBe(true);
  });

  it("different kinds, or an unknown kind: counted as overlapping", () => {
    const app = { ...netTarget("x"), kind: "app", hostPattern: null };
    const odd = { ...netTarget("other.example"), kind: "something-new" };
    expect(reorderCanChange(grant(), later({ targets: [app] }), agents)).toBe(
      true,
    );
    expect(reorderCanChange(grant(), later({ targets: [odd] }), agents)).toBe(
      true,
    );
    expect(targetsCanOverlap(odd, netTarget("api.example"))).toBe(true);
  });

  it("two secrets, a secret and a host, a connection with no id: counted as overlapping", () => {
    const secret = (id: string) => ({
      ...netTarget("x"),
      kind: "secret",
      hostPattern: null,
      secretId: id,
    });
    const noId = { ...netTarget("x"), kind: "connection", hostPattern: null };
    expect(targetsCanOverlap(secret("s1"), secret("s2"))).toBe(true);
    expect(targetsCanOverlap(secret("s1"), netTarget("other.example"))).toBe(
      true,
    );
    expect(targetsCanOverlap(noId, { ...noId, appConnectionId: "c1" })).toBe(
      true,
    );
  });

  it("a pattern with several wildcards meets a host only at its depth", () => {
    const many = netTarget("*.s3.*.example.com");
    expect(targetsCanOverlap(many, netTarget("b.s3.eu.example.com"))).toBe(
      true,
    );
    expect(targetsCanOverlap(many, netTarget("s3.example.com"))).toBe(false);
  });

  it("a later rule naming a profile: counted as overlapping", () => {
    const i = { agentId: null, userId: null, groupId: null, profileId: "p" };
    expect(reorderCanChange(grant(), later({ identities: [i] }), agents)).toBe(
      true,
    );
  });

  it("a later rule with no target matches nothing: cannot change", () => {
    expect(reorderCanChange(grant(), later({ targets: [] }), agents)).toBe(
      false,
    );
  });

  it("a later rule naming only an agent outside the workspace: cannot change", () => {
    expect(
      reorderCanChange(grant(), later({ identities: named("z") }), agents),
    ).toBe(false);
  });

  it("a later rule naming an agent of the workspace, a user or a group: can change", () => {
    expect(
      reorderCanChange(grant(), later({ identities: named("b") }), agents),
    ).toBe(true);
    for (const i of [
      { agentId: null, userId: "u", groupId: null, profileId: null },
      { agentId: null, userId: null, groupId: "g", profileId: null },
    ]) {
      expect(
        reorderCanChange(grant(), later({ identities: [i] }), agents),
      ).toBe(true);
    }
  });

  it("the same decision: cannot change, unless an approval, a rate limit or other conditions ride on it", () => {
    const allow = { action: "allow" };
    expect(reorderCanChange(grant(), later(allow), agents)).toBe(false);
    const conditions = [{ target: "path", operator: "contains", value: "x" }];
    expect(
      reorderCanChange(grant(), later({ ...allow, conditions }), agents),
    ).toBe(true);
    expect(
      reorderCanChange(
        grant({ conditions }),
        later({ ...allow, conditions }),
        agents,
      ),
    ).toBe(false);
    expect(
      reorderCanChange(
        grant(),
        later({ ...allow, requireApproval: true }),
        agents,
      ),
    ).toBe(true);
    expect(
      reorderCanChange(grant({ rateLimit: 10 }), later(allow), agents),
    ).toBe(true);
  });

  it("the plan refuses only the later rules that can change a decision", () => {
    const g = rule({
      id: "g",
      priority: 1,
      identities: named("a"),
      targets: [netTarget("api.example")],
    });
    const g2 = rule({
      id: "g2",
      priority: 1,
      identities: named("b"),
      targets: [netTarget("api.example")],
    });
    const disjoint = later({
      id: "disjoint",
      targets: [netTarget("x.example")],
    });
    const clash = later({ id: "clash" });
    expect(planOrganization(org([g, g2, disjoint])).refusals).toEqual([]);
    expect(planOrganization(org([g, g2, disjoint, clash])).refusals).toEqual([
      { reason: "refused: rules after a grant", ids: ["clash"] },
    ]);
  });
});

describe("rules that share a priority", () => {
  const custom = (over: Partial<MoveRule> & { id: string }) =>
    rule({
      source: "custom",
      action: "block",
      priority: 0,
      targets: [netTarget("api.example")],
      ...over,
    });
  const allow = custom({ id: "allow", action: "allow" });
  const block = custom({ id: "block" });
  const REASON =
    "refused: rules that share a priority and can decide differently";

  it("names a pair that can meet on one request and decide it differently", () => {
    expect(tiedRulesThatCanDiffer([block, allow])).toEqual(["allow", "block"]);
  });

  it("leaves a pair alone when it cannot change a decision", () => {
    // Another priority.
    expect(tiedRulesThatCanDiffer([block, { ...allow, priority: 1 }])).toEqual(
      [],
    );
    // The same decision.
    expect(tiedRulesThatCanDiffer([block, custom({ id: "b2" })])).toEqual([]);
    // Hosts that cannot meet.
    expect(
      tiedRulesThatCanDiffer([
        block,
        { ...allow, targets: [netTarget("other.example")] },
      ]),
    ).toEqual([]);
    // Each names agents alone, and they share none.
    expect(
      tiedRulesThatCanDiffer([
        { ...block, identities: named("a") },
        { ...allow, identities: named("b") },
      ]),
    ).toEqual([]);
    // One is off, or is the default rule.
    expect(
      tiedRulesThatCanDiffer([block, { ...allow, enabled: false }]),
    ).toEqual([]);
    expect(
      tiedRulesThatCanDiffer([block, { ...allow, isDefault: true }]),
    ).toEqual([]);
  });

  it("counts a pair as able to meet when one names an agent and the other anyone, a user or a group", () => {
    const user = [
      { agentId: null, userId: "u", groupId: null, profileId: null },
    ];
    for (const identities of [[], user, named("a")]) {
      expect(
        tiedRulesThatCanDiffer([
          { ...block, identities: named("a") },
          { ...allow, identities },
        ]),
      ).toEqual(["allow", "block"]);
    }
  });

  it("names every rule of three that share a priority, once", () => {
    expect(
      tiedRulesThatCanDiffer([block, allow, custom({ id: "b2" })]),
    ).toEqual(["allow", "b2", "block"]);
  });

  it("refuses a workspace the move would publish, and moves one whose tie cannot matter", () => {
    const g = [
      rule({ id: "ga", priority: 1, identities: named("a") }),
      rule({ id: "gb", priority: 1, identities: named("b") }),
    ];
    const refused = planOrganization(org([...g, block, allow]));
    expect(refused.moves).toEqual([]);
    expect(refused.refusals).toEqual([
      { reason: REASON, ids: ["allow", "block"] },
    ]);
    const moved = planOrganization(org([...g, block, custom({ id: "b2" })]));
    expect(moved.refusals).toEqual([]);
    expect(moved.moves).toHaveLength(1);
  });

  it("refuses an organization's tied rules only when one of its rules names a moved agent", () => {
    const at = (id: string, action: string, identities = named("zz")) =>
      rule({
        id,
        scope: "organization",
        workspaceId: null,
        source: "custom",
        action,
        priority: 0,
        identities,
        targets: [netTarget("o.example")],
      });
    // Nothing of the organization names a moved agent: its rules are
    // not touched.
    const untouched = [at("o1", "allow", []), at("o2", "block", [])];
    expect(
      planOrganization(org([], { organizationRules: untouched })).refusals,
    ).toEqual([]);
    // A rule naming a moved agent refuses the organization by itself, and
    // the tie is reported beside it.
    const rewritten = [
      ...untouched,
      { ...at("o3", "block", named("a")), priority: 5 },
    ];
    expect(
      planOrganization(org([], { organizationRules: rewritten })).refusals,
    ).toEqual([
      {
        reason: "not supported yet: an organization rule naming an agent",
        ids: ["o3"],
      },
      { reason: REASON, ids: ["o1", "o2"] },
      // The rule names one agent of two, so the workspace would be split.
      {
        reason: "refused: the split would change what an agent may do",
        ids: ["a"],
      },
    ]);
  });

  it("refuses a vault holding an agent with no profile row", () => {
    const inVault = (r: MoveRule): MoveRule => ({ ...r, workspaceId: "v" });
    const plan = planOrganization(
      org([], {
        workspaces: [],
        vaultsWithRowless: [
          {
            vaultId: "v",
            profileId: "p",
            agentIds: ["x"],
            draft: [inVault(block), inVault(allow)],
            published: [inVault(block), inVault(allow)],
            borrowedFromElsewhere: [],
          },
        ],
      }),
    );
    expect(plan.attaches).toEqual([]);
    expect(plan.refusals).toEqual([
      { reason: REASON, ids: ["allow", "block"] },
    ]);
  });
});

describe("the organization's items a vault's agents are given", () => {
  const LINKS = { linksOrganizationItems: true };
  const target = (
    over: Pick<MoveTarget, "kind"> & Partial<MoveTarget>,
  ): MoveTarget => ({
    ...netTarget("unused.example"),
    hostPattern: null,
    ...over,
  });
  const secret = (secretId: string) => target({ kind: "secret", secretId });
  const connection = (appConnectionId: string) =>
    target({ kind: "connection", appConnectionId });
  const grant = (id: string, agentId: string, targets: MoveTarget[]) =>
    rule({ id, identities: named(agentId), targets });
  const ITEMS: OrganizationItem[] = [
    { id: "os1", kind: "secret", storedInline: true },
    { id: "os2", kind: "secret", storedInline: false },
    { id: "oc1", kind: "app_connection", storedInline: false },
  ];
  const first = (plan: ReturnType<typeof planOrganization>) => {
    const move = plan.moves[0];
    if (!move) throw new Error(`refused: ${JSON.stringify(plan.refusals)}`);
    return move;
  };
  const three = (rules: MoveRule[]): OrganizationInput => {
    const input = org(rules, { organizationItems: ITEMS });
    const ws = input.workspaces[0];
    if (!ws) throw new Error("seed");
    ws.agents = [agent("a", 1), agent("b", 2), agent("c", 3)];
    return input;
  };

  it("a build that cannot give a vault such an item refuses as before, and names no item", () => {
    const input = org(
      [grant("g1", "a", [secret("os1")]), grant("g2", "b", [secret("os1")])],
      { organizationItems: ITEMS },
    );
    for (const plan of [
      planOrganization(input),
      planOrganization(input, { linksOrganizationItems: false }),
    ]) {
      expect(plan.refusals).toEqual([
        {
          reason: "not supported yet: organization credentials",
          ids: ["oc1", "os1", "os2"],
        },
      ]);
      expect(plan.moves).toEqual([]);
      expect(plan.unlinkedOrganizationItemIds).toEqual([]);
    }
    // With no such item the plan names none either.
    const plain = planOrganization(org([grant("g1", "a", [secret("os1")])]));
    expect(plain.moves.map((m) => m.sharedItemIds)).toEqual([[]]);
    expect(plain.unlinkedOrganizationItemIds).toEqual([]);
  });

  it("one vault: it is named the items its agents are given, and the rest are listed", () => {
    const plan = planOrganization(
      org(
        [grant("g1", "a", [secret("os1")]), grant("g2", "b", [secret("os1")])],
        { organizationItems: ITEMS },
      ),
      LINKS,
    );
    expect(plan.refusals).toEqual([]);
    expect(first(plan).sharedItemIds).toEqual(["os1"]);
    expect(first(plan).splits).toEqual([]);
    expect(plan.unlinkedOrganizationItemIds).toEqual(["oc1", "os2"]);
  });

  it("several vaults: each is named its own agents' items and no other's", () => {
    const plan = planOrganization(
      three([
        grant("ga", "a", [secret("os1")]),
        grant("gb", "b", [secret("os1")]),
        grant("gc1", "c", [secret("os1")]),
        grant("gc2", "c", [connection("oc1")]),
      ]),
      LINKS,
    );
    expect(plan.refusals).toEqual([]);
    const move = first(plan);
    expect(move.agentIds).toEqual(["a", "b"]);
    expect(move.sharedItemIds).toEqual(["os1"]);
    expect(move.splits.map((s) => [s.agentIds, s.sharedItemIds])).toEqual([
      [["c"], ["oc1", "os1"]],
    ]);
    expect(plan.unlinkedOrganizationItemIds).toEqual(["os2"]);
  });

  it("a vault whose agents are given none is named none, also when another vault is", () => {
    const input = org(
      [grant("g1", "a", [secret("os1")]), grant("g2", "b", [secret("os1")])],
      { organizationItems: ITEMS },
    );
    const other = rule({
      id: "h1",
      workspaceId: "ws2",
      identities: named("z"),
      targets: [netTarget("x.example")],
    });
    input.workspaces.push({
      id: "ws2",
      name: "Other",
      agents: [agent("z", 1)],
      draft: [other],
      published: [other],
      borrowedFromElsewhere: [],
      items: [],
      apiKeyIds: [],
    });
    input.workspaceNames.push("Other");
    const plan = planOrganization(input, LINKS);
    expect(plan.refusals).toEqual([]);
    expect(plan.moves.map((m) => [m.workspaceId, m.sharedItemIds])).toEqual([
      ["ws", ["os1"]],
      ["ws2", []],
    ]);
  });

  it("an item counts only through a live allow rule that names the agent and the item by id", () => {
    const given = (rules: MoveRule[]) =>
      organizationItemsGivenTo("a", rules, ITEMS);
    expect(
      given([grant("g", "a", [secret("os1"), connection("oc1")])]),
    ).toEqual(["oc1", "os1"]);
    // Another agent's rule, a block, a rule that is off, the default rule,
    // and a rule with no identity give the agent nothing.
    expect(given([grant("g", "b", [secret("os1")])])).toEqual([]);
    expect(
      given([rule({ ...grant("g", "a", [secret("os1")]), action: "block" })]),
    ).toEqual([]);
    expect(
      given([rule({ ...grant("g", "a", [secret("os1")]), enabled: false })]),
    ).toEqual([]);
    expect(
      given([rule({ ...grant("g", "a", [secret("os1")]), isDefault: true })]),
    ).toEqual([]);
    expect(given([rule({ id: "g", targets: [secret("os1")] })])).toEqual([]);
    // An item the organization does not hold, and an id of the other kind.
    expect(given([grant("g", "a", [secret("ws-secret")])])).toEqual([]);
    expect(given([grant("g", "a", [secret("oc1")])])).toEqual([]);
    expect(given([grant("g", "a", [connection("os1")])])).toEqual([]);
    // A rule on every item of a level names no item.
    expect(
      given([
        grant("g", "a", [
          target({ kind: "secret", secretScope: "organization" }),
        ]),
      ]),
    ).toEqual([]);
  });

  it("reads the organization's items an agent holds by its own allow rules", () => {
    const user = [
      { agentId: null, userId: "u1", groupId: null, profileId: null },
    ];
    const rules: MoveRule[] = [
      grant("r1", "a", [secret("os1")]),
      grant("r2", "a", [connection("oc1"), secret("ws-secret")]),
      grant("r3", "b", [secret("os2")]),
      rule({ ...grant("r4", "a", [secret("os2")]), action: "block" }),
      rule({ ...grant("r5", "a", [secret("os2")]), isDefault: true }),
      rule({ id: "r6", targets: [secret("os2")] }),
      rule({ id: "r7", identities: user, targets: [secret("os2")] }),
      grant("r8", "a", [
        target({ kind: "secret", secretScope: "organization" }),
      ]),
    ];
    expect(organizationItemsGivenTo("a", rules, ITEMS)).toEqual(["oc1", "os1"]);
    expect(organizationItemsGivenTo("b", rules, ITEMS)).toEqual(["os2"]);
  });

  it("refuses a rule on every item of the organization's level, secrets or one app's connections", () => {
    const REASON =
      "not supported yet: a grant on every organization credential";
    const everySecret = target({ kind: "secret", secretScope: "organization" });
    const everyConnection = target({
      kind: "app",
      appProvider: "gmail",
      appConnectionScope: "organization",
    });
    for (const t of [everySecret, everyConnection]) {
      const input = org([grant("g1", "a", [t]), grant("g2", "b", [t])], {
        organizationItems: ITEMS,
      });
      const plan = planOrganization(input, LINKS);
      expect(plan.refusals).toEqual([{ reason: REASON, ids: ["g1", "g2"] }]);
      expect(plan.moves).toEqual([]);
      // A build that cannot give a vault such an item never says this.
      expect(planOrganization(input).refusals.map((r) => r.reason)).toEqual([
        "not supported yet: organization credentials",
      ]);
    }
    // The workspace's own level is not the organization's.
    const own = target({ kind: "secret", secretScope: "workspace" });
    expect(
      planOrganization(
        org([grant("g1", "a", [own]), grant("g2", "b", [own])], {
          organizationItems: ITEMS,
        }),
        LINKS,
      ).refusals,
    ).toEqual([]);
    // A rule that is off, a rule that names no one (it gives no one a
    // credential), and one that names only a vault's profile.
    const off = rule({
      ...grant("g0", "a", [everySecret]),
      enabled: false,
    });
    const forNoOne = rule({
      id: "e0",
      source: "custom",
      priority: 0,
      targets: [everySecret],
    });
    expect(
      planOrganization(
        org([off, forNoOne, grant("g1", "a", []), grant("g2", "b", [])], {
          organizationItems: ITEMS,
        }),
        LINKS,
      ).refusals,
    ).toEqual([]);
    const onProfile = rule({
      id: "p1",
      workspaceId: "v",
      source: "permission",
      identities: [
        { agentId: null, userId: null, groupId: null, profileId: "p" },
      ],
      targets: [everySecret],
    });
    expect(
      planOrganization(
        org([], {
          workspaces: [],
          organizationItems: ITEMS,
          vaultsWithRowless: [
            {
              vaultId: "v",
              profileId: "p",
              agentIds: ["x"],
              draft: [onProfile],
              published: [onProfile],
              borrowedFromElsewhere: [],
            },
          ],
        }),
        LINKS,
      ).refusals.map((r) => r.reason),
    ).not.toContain(REASON);
  });

  it("refuses a rule naming a user or a group that gives one of the organization's items", () => {
    const REASON =
      "not supported yet: a rule naming a user or a group that gives an organization credential";
    const user = [
      { agentId: null, userId: "u1", groupId: null, profileId: null },
    ];
    const group = [
      { agentId: null, userId: null, groupId: "gr1", profileId: null },
    ];
    const allow = (id: string, identities: MoveRule["identities"]) =>
      rule({
        id,
        source: "custom",
        priority: 0,
        identities,
        targets: [secret("os1")],
      });
    for (const [id, identities] of [
      ["by-user", user],
      ["by-group", group],
    ] as const) {
      const plan = planOrganization(
        org([allow(id, identities)], { organizationItems: ITEMS }),
        LINKS,
      );
      expect(plan.refusals).toEqual([{ reason: REASON, ids: [id] }]);
      expect(plan.moves).toEqual([]);
    }
    // The same rule at the organization's own level.
    const atOrganization = rule({
      ...allow("org-by-user", user),
      scope: "organization",
      workspaceId: null,
    });
    expect(
      planOrganization(
        org([], {
          organizationItems: ITEMS,
          organizationRules: [atOrganization],
        }),
        LINKS,
      ).refusals,
    ).toEqual([{ reason: REASON, ids: ["org-by-user"] }]);
    // A block, and an allow of an item the organization does not hold.
    // Each at its own priority: two that share one are refused for that.
    const block = rule({
      ...allow("blocks", user),
      action: "block",
      priority: 1,
    });
    const ownItem = rule({
      ...allow("own-item", user),
      targets: [secret("ws-secret")],
    });
    expect(
      planOrganization(
        org([block, ownItem], { organizationItems: ITEMS }),
        LINKS,
      ).refusals,
    ).toEqual([]);
  });

  describe("an agent with no profile row in a vault", () => {
    const onProfile = [
      { agentId: null, userId: null, groupId: null, profileId: "p" },
    ];
    const vaultWith = (rules: MoveRule[]): OrganizationInput =>
      org([], {
        workspaces: [],
        organizationItems: ITEMS,
        vaultsWithRowless: [
          {
            vaultId: "v",
            profileId: "p",
            agentIds: ["x"],
            draft: rules,
            published: rules,
            borrowedFromElsewhere: [],
          },
        ],
      });
    const pair = (t: MoveTarget) => [
      rule({
        id: "p1",
        priority: 1,
        workspaceId: "v",
        source: "permission",
        identities: onProfile,
        targets: [t],
      }),
      rule({
        id: "g1",
        priority: 2,
        workspaceId: "v",
        identities: named("x"),
        targets: [t],
      }),
    ];

    it("is attached when it is given none of the organization's items", () => {
      const input = vaultWith(pair(netTarget("a.example")));
      const plan = planOrganization(input, LINKS);
      expect(plan.refusals).toEqual([]);
      expect(plan.attaches.map((a) => a.agentIds)).toEqual([["x"]]);
      // No vault of this plan is given an item, so all three are listed.
      expect(plan.unlinkedOrganizationItemIds).toEqual(["oc1", "os1", "os2"]);
      // The build that cannot give a vault such an item still refuses it.
      expect(planOrganization(input).attaches).toEqual([]);
    });

    it("is attached while it is given one, and the vault is given it only when its profile has no permission rows", () => {
      const kept = planOrganization(vaultWith(pair(secret("os1"))), LINKS);
      expect(kept.refusals).toEqual([]);
      expect(kept.attaches.map((a) => a.sharedItemIds)).toEqual([[]]);
      const grantOnly = pair(secret("os1")).filter((r) => r.id === "g1");
      const merged = planOrganization(vaultWith(grantOnly), LINKS);
      expect(merged.attaches.map((a) => a.sharedItemIds)).toEqual([["os1"]]);
      expect(merged.unlinkedOrganizationItemIds).toEqual(["oc1", "os2"]);
    });
  });

  it("the plan's text changes when an item a vault is named changes", () => {
    const rules = [
      grant("g1", "a", [secret("os1")]),
      grant("g2", "b", [secret("os1")]),
    ];
    const withItem = planOrganization(
      org(rules, { organizationItems: ITEMS }),
      LINKS,
    );
    // The same rules, and the organization no longer holds that secret.
    const without = planOrganization(
      org(rules, {
        organizationItems: ITEMS.filter((i) => i.id !== "os1"),
      }),
      LINKS,
    );
    expect(first(withItem).sharedItemIds).toEqual(["os1"]);
    expect(first(without).sharedItemIds).toEqual([]);
    expect(planFingerprint(withItem)).not.toBe(planFingerprint(without));
  });

  describe("a build that cannot give a vault such an item at all", () => {
    const LEAVES = {
      linksOrganizationItems: false,
      leavesOrganizationItems: true,
    };
    const ALL = ["oc1", "os1", "os2"];
    const CREDENTIALS = "not supported yet: organization credentials";
    const held = () =>
      org(
        [grant("g1", "a", [secret("os1")]), grant("g2", "b", [secret("os1")])],
        { organizationItems: ITEMS },
      );

    it("moves the organization as if it held none, and names the items it leaves", () => {
      const plan = planOrganization(held(), LEAVES);
      expect(plan.refusals).toEqual([]);
      expect(plan.moves.map((m) => m.workspaceId)).toEqual(["ws"]);
      // No vault is given one, and none is listed as waiting for a vault.
      expect(first(plan).sharedItemIds).toEqual([]);
      expect(first(plan).scopeChanges).toEqual([]);
      expect(plan.unlinkedOrganizationItemIds).toEqual([]);
      expect(plan.unusedOrganizationItemIds).toEqual(ALL);
      // Apart from that list, the plan is the one of an organization that
      // holds none.
      const none = planOrganization({ ...held(), organizationItems: [] });
      expect({ ...plan, unusedOrganizationItemIds: [] }).toEqual(none);
      expect(none.unusedOrganizationItemIds).toEqual([]);
    });

    it("a build that can give a vault one still refuses until it is asked to", () => {
      for (const options of [
        undefined,
        { linksOrganizationItems: false },
        { linksOrganizationItems: false, leavesOrganizationItems: false },
      ]) {
        const plan = planOrganization(held(), options);
        expect(plan.refusals).toEqual([{ reason: CREDENTIALS, ids: ALL }]);
        expect(plan.moves).toEqual([]);
        expect(plan.unusedOrganizationItemIds).toEqual([]);
      }
    });

    it("has no effect on a build that gives vaults the items", () => {
      const both = planOrganization(held(), {
        linksOrganizationItems: true,
        leavesOrganizationItems: true,
      });
      expect(both).toEqual(planOrganization(held(), LINKS));
      expect(first(both).sharedItemIds).toEqual(["os1"]);
      expect(both.unusedOrganizationItemIds).toEqual([]);
    });

    it("attaches an agent with no profile row, which the organization's items alone kept out", () => {
      const input = org([], {
        workspaces: [],
        organizationItems: ITEMS,
        vaultsWithRowless: [
          {
            vaultId: "v",
            profileId: "p",
            agentIds: ["x"],
            draft: [],
            published: [],
            borrowedFromElsewhere: [],
          },
        ],
      });
      const plan = planOrganization(input, LEAVES);
      expect(plan.refusals).toEqual([]);
      expect(plan.attaches.map((a) => a.agentIds)).toEqual([["x"]]);
      expect(plan.unusedOrganizationItemIds).toEqual(ALL);
      // The build that can give a vault one refuses until asked to.
      expect(planOrganization(input).refusals).toEqual([
        { reason: CREDENTIALS, ids: ALL },
      ]);
      // Its other reasons still keep it out: a key borrowed from elsewhere.
      const borrows = org([], {
        workspaces: [],
        organizationItems: ITEMS,
        vaultsWithRowless: [
          {
            vaultId: "v",
            profileId: "p",
            agentIds: ["x"],
            draft: [],
            published: [],
            borrowedFromElsewhere: ["c9"],
          },
        ],
      });
      const refused = planOrganization(borrows, LEAVES);
      expect(refused.refusals).toEqual([
        { reason: "not supported yet: borrowed key", ids: ["c9"] },
      ]);
      expect(refused.unusedOrganizationItemIds).toEqual([]);
    });

    it("does not refuse a grant on every item of the organization, which a build that gives vaults the items refuses", () => {
      const REASON =
        "not supported yet: a grant on every organization credential";
      const every = target({ kind: "secret", secretScope: "organization" });
      const input = org(
        [grant("g1", "a", [every]), grant("g2", "b", [every])],
        {
          organizationItems: ITEMS,
        },
      );
      expect(planOrganization(input, LINKS).refusals).toEqual([
        { reason: REASON, ids: ["g1", "g2"] },
      ]);
      const plan = planOrganization(input, LEAVES);
      expect(plan.refusals).toEqual([]);
      expect(plan.unusedOrganizationItemIds).toEqual(ALL);
    });

    it("does not refuse a rule naming a user that gives one of the organization's items, which a build that gives vaults the items refuses", () => {
      const REASON =
        "not supported yet: a rule naming a user or a group that gives an organization credential";
      const byUser = rule({
        id: "by-user",
        source: "custom",
        priority: 0,
        identities: [
          { agentId: null, userId: "u1", groupId: null, profileId: null },
        ],
        targets: [secret("os1")],
      });
      const input = org([byUser], { organizationItems: ITEMS });
      expect(planOrganization(input, LINKS).refusals).toEqual([
        { reason: REASON, ids: ["by-user"] },
      ]);
      const plan = planOrganization(input, LEAVES);
      expect(plan.refusals).toEqual([]);
      expect(plan.unusedOrganizationItemIds).toEqual(ALL);
    });

    it("never makes a workspace's item the organization's: an item the agents of several groups use merges the workspace", () => {
      const input = org(
        [
          grant("g1", "a", [secret("own"), netTarget("a.example")]),
          grant("g2", "b", [secret("own"), netTarget("b.example")]),
        ],
        { organizationItems: ITEMS },
      );
      const ws = input.workspaces[0];
      if (!ws) throw new Error("seed");
      ws.items = [{ id: "own", kind: "secret", tiedToWorkspace: false }];
      const plan = planOrganization(input, LEAVES);
      expect(plan.refusals).toEqual([]);
      expect(first(plan).merged).toBe(true);
      expect(first(plan).scopeChanges).toEqual([]);
      expect(first(plan).sharedItemIds).toEqual([]);
    });

    it("names the items also for an organization with nothing left to move, so a second run counts the same", () => {
      const plan = planOrganization(
        org([], { workspaces: [], organizationItems: ITEMS }),
        LEAVES,
      );
      expect(plan.refusals).toEqual([]);
      expect(plan.moves).toEqual([]);
      expect(plan.attaches).toEqual([]);
      expect(plan.unusedOrganizationItemIds).toEqual(ALL);
    });

    it("the plan's text changes when the organization gains an item, so a plan made before is turned away", () => {
      const before = planOrganization(held(), LEAVES);
      const after = planOrganization(
        {
          ...held(),
          organizationItems: [
            ...ITEMS,
            { id: "os9", kind: "secret", storedInline: true },
          ],
        },
        LEAVES,
      );
      expect(after.unusedOrganizationItemIds).toEqual([...ALL, "os9"]);
      expect(planFingerprint(after)).not.toBe(planFingerprint(before));
    });
  });
});

describe("the record's tables", () => {
  afterEach(() => initVaultMoveHooks(null));

  it("maps every kind the move writes to a table", () => {
    for (const kind of KINDS_WRITTEN_BY_MOVE) {
      expect(moveRecordTable(kind)).toMatch(/^[a-z_0-9]+$/);
    }
    expect(MOVE_RECORD_KINDS).toEqual([
      "vault",
      "vault_unsplit",
      "agent",
      "secret",
      "app_connection",
      "rule",
      "vault_access",
      "item_vault_link",
      "secret_scope",
      "app_connection_scope",
    ]);
    expect(moveRecordTable("item_vault_link")).toBe("item_vault_links");
  });

  it("an item that became the organization's is recorded from the workspace it left to the item, each in its own table", () => {
    expect(moveRecordTable("secret_scope")).toBe(moveRecordTable("secret"));
    expect(moveRecordTable("app_connection_scope")).toBe(
      moveRecordTable("app_connection"),
    );
    for (const kind of MOVE_RECORD_KINDS) {
      const scope = kind === "secret_scope" || kind === "app_connection_scope";
      expect(moveRecordSourceTable(kind), kind).toBe(
        scope ? moveRecordTable("vault") : moveRecordTable(kind),
      );
    }
  });

  it("names the sharing table only through the build's hook", () => {
    expect(moveRecordTable("vault_access")).toBeNull();
    initVaultMoveHooks({ vaultAccessTable: "t" });
    expect(moveRecordTable("vault_access")).toBe("t");
  });

  it("writes the sharing kind only in a build that names its table", () => {
    expect(kindsWrittenByMove()).toEqual(KINDS_WRITTEN_BY_MOVE);
    expect(kindsWrittenByMove()).not.toContain("vault_access");
    initVaultMoveHooks({ vaultAccessTable: "t" });
    expect(kindsWrittenByMove()).toEqual([
      ...KINDS_WRITTEN_BY_MOVE,
      "vault_access",
    ]);
  });

  it("writes the kind of a row that gives a vault an item only in a build that can write one", () => {
    expect(kindsWrittenByMove()).not.toContain("item_vault_link");
    expect(kindsWrittenByMove()).not.toContain("secret_scope");
    expect(kindsWrittenByMove()).not.toContain("app_connection_scope");
    initVaultMoveHooks({ vaultAccessTable: null, linkItems: null });
    expect(kindsWrittenByMove()).toEqual(KINDS_WRITTEN_BY_MOVE);
    initVaultMoveHooks({ vaultAccessTable: null, linkItems: async () => [] });
    expect(kindsWrittenByMove()).toEqual([
      ...KINDS_WRITTEN_BY_MOVE,
      "item_vault_link",
      "secret_scope",
      "app_connection_scope",
    ]);
  });

  it("the shared move code never names the table of those rows as a model: only the build's hook reads or writes it", () => {
    const folder = dirname(fileURLToPath(import.meta.url));
    const sources = readdirSync(folder).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
    );
    expect(sources).toContain("apply.ts");
    for (const file of sources) {
      const text = readFileSync(join(folder, file), "utf8");
      expect(text, file).not.toContain("itemVaultLink");
      // The record names the table, as text, and nothing else does.
      expect(text.includes("item_vault_links"), file).toBe(
        file === "record.ts",
      );
    }
  });
});

describe("reseal and the retry check", () => {
  // A stand-in that, like the real backends, gives a fresh ciphertext per
  // call, and like a v2 value opens only for the owner it was sealed for:
  // reseal's contract, not the cipher, is under test.
  let n = 0;
  const tag = (o: CiphertextOwner) =>
    `${o.orgId}/${o.table}/${o.rowId}/${o.column}`;
  const cryptoService: CryptoService = {
    ...CAN_SEAL,
    encrypt: async (p, owner) => `c${n++}:${tag(owner)}:${p}`,
    decrypt: async (c, owner) => {
      const [, sealedFor, plain] = c.split(":");
      if (sealedFor !== tag(owner) || plain === undefined) {
        throw new Error("wrong owner");
      }
      return plain;
    },
  };
  const ORG = "org1";
  const from: SealedRow = {
    table: "secrets",
    column: "encrypted_value",
    id: "s1",
  };
  const to: SealedRow = { ...from, id: "s2" };
  const ownerOf = (row: SealedRow, orgId = ORG): CiphertextOwner => ({
    orgId,
    table: row.table,
    rowId: row.id,
    column: row.column,
  });

  it("encrypts again: a new ciphertext of the same value", async () => {
    const stored = await cryptoService.encrypt("v", ownerOf(from));
    const r = await reseal(cryptoService, ORG, stored, from, to);
    expect(r.sealed).not.toBe(stored);
    expect(await cryptoService.decrypt(r.sealed, ownerOf(to))).toBe("v");
    expect(r.readCiphertext).toBe(stored);
  });

  it("seals the copy for its own row, never for the source's", async () => {
    const stored = await cryptoService.encrypt("v", ownerOf(from));
    const r = await reseal(cryptoService, ORG, stored, from, to);
    await expect(
      cryptoService.decrypt(r.sealed, ownerOf(from)),
    ).rejects.toThrow("wrong owner");
    await expect(
      cryptoService.decrypt(r.sealed, ownerOf(to, "org2")),
    ).rejects.toThrow("wrong owner");
  });

  it("opens the source only for the source row", async () => {
    // A value sealed for another row, planted in the source's cell.
    const moved = await cryptoService.encrypt("v", ownerOf(to));
    await expect(reseal(cryptoService, ORG, moved, from, to)).rejects.toThrow(
      "wrong owner",
    );
    // The same row id in another organization does not open it either.
    const foreign = await cryptoService.encrypt("v", ownerOf(from, "org2"));
    await expect(reseal(cryptoService, ORG, foreign, from, to)).rejects.toThrow(
      "wrong owner",
    );
  });

  it("writes only on an exact byte match", async () => {
    const r = await reseal(
      cryptoService,
      ORG,
      await cryptoService.encrypt("v", ownerOf(from)),
      from,
      to,
    );
    expect(
      changedSinceReseal([r], new Map([["s1", r.readCiphertext]])),
    ).toEqual([]);
    expect(
      changedSinceReseal([r], new Map([["s1", `${r.readCiphertext} `]])),
    ).toEqual(["s1"]);
    expect(changedSinceReseal([r], new Map())).toEqual(["s1"]);
    expect(changedSinceReseal([r], new Map([["s1", null]]))).toEqual(["s1"]);
  });
});

describe("reseal with the real cipher", () => {
  // The stand-in above proves reseal's own contract. This proves the data
  // move reads through the real reader: a source in the current format
  // opens only when the seal covers its key id and its own row.
  interface V2Fixture {
    keyB64: string;
    cases: { plaintext: string; owner: CiphertextOwner; expected: string }[];
    sealedWithoutKeyId: { case: number; value: string };
  }
  const fixture = JSON.parse(
    readFileSync(
      join(import.meta.dirname, "../../lib/ciphertext-v2.fixture.json"),
      "utf8",
    ),
  ) as V2Fixture;

  const real = async (): Promise<CryptoService> => {
    vi.resetModules();
    vi.stubEnv("SECRET_ENCRYPTION_KEY", fixture.keyB64);
    return (await import("../../lib/crypto")).cryptoService;
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const c = fixture.cases[0];
  if (!c) throw new Error("fixture has no cases");
  if (c.owner.table !== "secrets" || c.owner.column !== "encrypted_value") {
    throw new Error("fixture case 0 is not a secret value");
  }
  const from: SealedRow = {
    table: "secrets",
    column: "encrypted_value",
    id: c.owner.rowId,
  };
  const to: SealedRow = { ...from, id: "row_copy_1" };

  it("opens a source whose seal covers its key id, and seals a copy", async () => {
    const crypto = await real();
    const r = await reseal(crypto, c.owner.orgId, c.expected, from, to);
    expect(r.readCiphertext).toBe(c.expected);
    expect(r.sealed).not.toBe(c.expected);
    expect(await crypto.decrypt(r.sealed, { ...c.owner, rowId: to.id })).toBe(
      c.plaintext,
    );
  });

  it("refuses a source sealed without the key id", async () => {
    const crypto = await real();
    await expect(
      reseal(crypto, c.owner.orgId, fixture.sealedWithoutKeyId.value, from, to),
    ).rejects.toThrow(/unable to authenticate data/);
  });

  it("refuses a source planted from another row or organization", async () => {
    const crypto = await real();
    const other: SealedRow = { ...from, id: "row_other" };
    await expect(
      reseal(crypto, c.owner.orgId, c.expected, other, to),
    ).rejects.toThrow(/unable to authenticate data/);
    await expect(
      reseal(crypto, "org_other", c.expected, from, to),
    ).rejects.toThrow(/unable to authenticate data/);
  });
});

describe("grants made in another order, and the merge", () => {
  const conn = (id: string, over: Partial<MoveTarget> = {}): MoveTarget => ({
    ...netTarget("x"),
    kind: "connection",
    hostPattern: null,
    appConnectionId: id,
    ...over,
  });
  const g = (
    id: string,
    agentId: string,
    priority: number,
    targets: MoveTarget[],
    over: Partial<MoveRule> = {},
  ) => rule({ id, priority, identities: named(agentId), targets, ...over });
  const ws = (rules: MoveRule[], agents = [agent("a", 1), agent("b", 2)]) =>
    org(rules, {
      workspaces: [
        {
          id: "ws",
          name: "Team",
          agents,
          draft: rules,
          published: rules,
          borrowedFromElsewhere: [],
          items: [
            { id: "c1", kind: "app_connection", tiedToWorkspace: false },
            { id: "c2", kind: "app_connection", tiedToWorkspace: false },
          ],
          apiKeyIds: [],
        },
      ],
    });
  const view = (p: {
    action: string;
    requireApproval: boolean;
    targets: MoveTarget[];
  }) =>
    `${p.targets[0]?.appConnectionId}:${p.targets[0]?.appTools.join(",") || "*"}:${p.action}${p.requireApproval ? "+ask" : ""}`;

  it("groups two agents with the same grants made in a different order", () => {
    const rules = [
      g("a1", "a", 1, [conn("c1")]),
      g("a2", "a", 2, [conn("c2")]),
      g("b1", "b", 3, [conn("c2")]),
      g("b2", "b", 4, [conn("c1")]),
    ];
    expect(groupingKey("a", rules, [])).toBe(groupingKey("b", rules, []));
    const plan = planOrganization(ws(rules));
    expect(plan.refusals).toEqual([]);
    expect(plan.moves[0]?.merged).toBe(false);
    expect(plan.moves[0]?.splits).toEqual([]);
    expect(plan.moves[0]?.agentIds).toEqual(["a", "b"]);
  });

  it("keeps the order of one item's rows in the key: a stack in another order is another group", () => {
    const tools = conn("c1", { appTools: ["t"] });
    const rules = [
      g("a1", "a", 1, [tools], { action: "block" }),
      g("a2", "a", 2, [conn("c1")]),
      g("b1", "b", 3, [conn("c1")]),
      g("b2", "b", 4, [tools], { action: "block" }),
    ];
    expect(groupingKey("a", rules, [])).not.toBe(groupingKey("b", rules, []));
  });

  it("merges a workspace whose groups share an item: shared rows as they are, the rest ask, tool rows before the catch-all", () => {
    const tools = conn("c1", { appTools: ["send"] });
    const rules = [
      // Both hold c1 allowed in full.
      g("a1", "a", 1, [conn("c1")]),
      g("b1", "b", 2, [conn("c1")]),
      // Only a blocks the send tool on c1: that becomes ask, and goes
      // before the catch-all allow.
      g("a2", "a", 3, [tools], { action: "block" }),
      // Only b holds c2: ask.
      g("b2", "b", 4, [conn("c2")]),
      // A rate limit only a has: as it is.
      g("a3", "a", 5, [conn("c2")], {
        action: "rate_limit",
        rateLimit: 5,
        rateLimitWindow: "minute",
      }),
    ];
    const plan = planOrganization(ws(rules));
    expect(plan.refusals).toEqual([]);
    const [move] = plan.moves;
    expect(move?.merged).toBe(true);
    expect(move?.agentIds).toEqual(["a", "b"]);
    expect(move?.splits).toEqual([]);
    expect(move?.grantRuleIds).toEqual(["a1", "a2", "a3", "b1", "b2"]);
    expect(move?.permissions.map(view)).toEqual([
      "c1:send:allow+ask",
      "c1:*:allow",
      "c2:*:rate_limit",
      "c2:*:allow+ask",
    ]);
    expect(move?.permissionsMadeAsk).toBe(2);
  });

  it("writes once the copies a merge makes equal", () => {
    // a allows c2, b asks c2: both become the same ask.
    const rules = [
      g("a1", "a", 1, [conn("c1")]),
      g("b1", "b", 2, [conn("c1")]),
      g("a2", "a", 3, [conn("c2")]),
      g("b2", "b", 4, [conn("c2")], { requireApproval: true }),
    ];
    const plan = planOrganization(ws(rules));
    expect(plan.moves[0]?.permissions.map(view)).toEqual([
      "c1:*:allow",
      "c2:*:allow+ask",
    ]);
  });

  it("gives a merged vault every organization item any of its agents holds, on a build that links them", () => {
    const rules = [
      g("a1", "a", 1, [conn("c1")]),
      g("b1", "b", 2, [conn("c1")]),
      g("a2", "a", 3, [conn("c2")]),
      g("b2", "b", 4, [
        {
          ...netTarget("x"),
          kind: "secret",
          hostPattern: null,
          secretId: "s1",
        },
      ]),
    ];
    const input = ws(rules);
    input.organizationItems = [ORG_SECRET];
    const plan = planOrganization(input, { linksOrganizationItems: true });
    expect(plan.refusals).toEqual([]);
    expect(plan.moves[0]?.merged).toBe(true);
    expect(plan.moves[0]?.sharedItemIds).toEqual(["s1"]);
    expect(plan.unlinkedOrganizationItemIds).toEqual([]);
  });

  it("mergePermissions alone: a block every agent has stays a block", () => {
    const rules = [
      g("a1", "a", 1, [conn("c1")], { action: "block" }),
      g("b1", "b", 2, [conn("c1")], { action: "block" }),
    ];
    expect(mergePermissions(rules, ["a", "b"]).permissions.map(view)).toEqual([
      "c1:*:block",
    ]);
  });
});
