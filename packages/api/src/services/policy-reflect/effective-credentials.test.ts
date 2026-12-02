import { beforeEach, describe, expect, it, vi } from "vitest";
import { profileOf, vaultProfileRows } from "../../testing/vault-profile-mock";

// The effective-credentials reflection's contracts (step 9.7b, EFFECTIVE-access
// framing): each credential the agent can inject is tagged with what it can DO
// under the rules (Usable / Limited / Blocked) — an all-mode agent BLOCKED from
// a provider reads "Blocked", not "available" (the user's reported case). Plus
// the inject_select injectable-set law (all-mode pool / selective assigned ∪
// rule grants, explicit-identity-only, pool grants expanded), the org+workspace
// fence on rule-named ids (cross-org bait), and collapsed org redaction. The db
// is mocked at the boundary; queries are routed by their where/select shape.

const state = vi.hoisted(() => ({
  calls: [] as { model: string; op: string; args: unknown }[],
  responders: new Map<string, (args: unknown) => unknown>(),
  aggregate: { _max: { generation: 1 as number | null } },
}));

const record = vi.hoisted(
  () =>
    (model: string) =>
    (op: string) =>
    async (args: unknown): Promise<unknown> => {
      state.calls.push({ model, op, args });
      if (op === "aggregate") return state.aggregate;
      const responder = state.responders.get(`${model}.${op}`);
      return responder ? responder(args) : [];
    },
);

vi.mock("@onecli/db", () => {
  const model = (name: string) => ({
    findMany: record(name)("findMany"),
    findFirst: record(name)("findFirst"),
    aggregate: record(name)("aggregate"),
  });
  return {
    Prisma: {},
    db: {
      agent: model("agent"),
      workspaceAccess: model("workspaceAccess"),
      group: model("group"),
      groupMember: model("groupMember"),
      // No agent has a profile row: every agent takes the per-agent path.
      agentProfile: model("agentProfile"),
      organizationMember: model("organizationMember"),
      secret: model("secret"),
      appConnection: model("appConnection"),
      policyRuleV2: model("policyRuleV2"),
    },
  };
});

const { effectiveCredentials } = await import("./effective-credentials");
import type { SimRuleRow } from "../policy-simulate/load-rules";

beforeEach(() => {
  state.calls = [];
  state.responders = new Map();
  // Every agent is on a vault profile of its own (`profileOf`).
  state.responders.set(
    "agentProfile.findMany",
    vaultProfileRows("org-1", "p1"),
  );
  state.aggregate = { _max: { generation: 1 } };
});

// ── row builders ─────────────────────────────────────────────────────────────

const simRow = (over: Partial<SimRuleRow>): SimRuleRow =>
  ({
    id: "r1",
    scope: "workspace",
    workspaceId: "p1",
    organizationId: null,
    status: "published",
    generation: 1,
    priority: 1,
    enabled: true,
    isDefault: false,
    logicalId: "l1",
    source: "custom",
    name: "Rule",
    description: null,
    action: "allow",
    rateLimit: null,
    rateLimitWindow: null,
    requireApproval: false,
    conditions: null,
    createdByUserId: null,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    identities: [],
    targets: [],
    ...over,
  }) as SimRuleRow;

const identityRow = (
  over: Partial<SimRuleRow["identities"][number]>,
): SimRuleRow["identities"][number] =>
  ({
    id: "i1",
    ruleId: "r1",
    agentId: null,
    userId: null,
    groupId: null,
    ...over,
  }) as SimRuleRow["identities"][number];

const targetRow = (
  over: { kind: string } & Partial<SimRuleRow["targets"][number]>,
): SimRuleRow["targets"][number] =>
  ({
    id: "t1",
    ruleId: "r1",
    appProvider: null,
    appTools: [],
    appConnectionScope: null,
    appConnectionId: null,
    secretId: null,
    secretScope: null,
    hostPattern: null,
    pathPattern: null,
    method: null,
    ...over,
  }) as SimRuleRow["targets"][number];

// ── stub routing (by where/select shape) ─────────────────────────────────────

type SecretRow = {
  id: string;
  name: string;
  hostPattern: string;
  scope?: string;
  workspaceId?: string | null;
};
type ConnRow = {
  id: string;
  label: string | null;
  provider: string;
  scope?: string;
  workspaceId?: string | null;
};

const armStubs = (opts: {
  agent?: { id: string } | null;
  orgRows?: SimRuleRow[];
  workspaceRows?: SimRuleRow[];
  poolSecrets?: SecretRow[];
  poolConnections?: ConnRow[];
  ruleSecrets?: SecretRow[];
  ruleConnections?: ConnRow[];
  scopeSecrets?: SecretRow[];
  scopeConnections?: ConnRow[];
  /** What `loadSecretHosts` reads: the fenced id → host map. */
  hostSecrets?: SecretRow[];
}) => {
  state.responders.set("agent.findFirst", () =>
    opts.agent !== undefined ? opts.agent : { id: "agent-1" },
  );
  // Honour the `source: { not: … }` filter so the DECISION load (equipment
  // dropped) and the INJECTION load (equipment kept) genuinely differ — without
  // this a test passes whichever load the code uses.
  state.responders.set("policyRuleV2.findMany", (args) => {
    const where = (
      args as {
        where: { scope: string; source?: { not?: string } };
      }
    ).where;
    const rows =
      where.scope === "organization"
        ? (opts.orgRows ?? [])
        : (opts.workspaceRows ?? []);
    const excluded = where.source?.not;
    return rows.filter(
      (r: { source?: string }) =>
        excluded === undefined || (r.source ?? "custom") !== excluded,
    );
  });
  state.responders.set("secret.findMany", (args) => {
    const a = args as {
      where: Record<string, unknown>;
      select: Record<string, boolean>;
    };
    if (a.where.id) return opts.ruleSecrets ?? [];
    if (a.select.scope && !a.select.name)
      return (opts.hostSecrets ?? []).map((s) => ({
        id: s.id,
        hostPattern: s.hostPattern,
        scope: s.scope ?? "workspace",
      })); // loadSecretHosts
    if (a.select.scope && a.select.name) return opts.scopeSecrets ?? []; // scope-expand
    return opts.poolSecrets ?? [];
  });
  state.responders.set("appConnection.findMany", (args) => {
    const a = args as {
      where: Record<string, unknown>;
      select: Record<string, boolean>;
    };
    if (a.where.id) return opts.ruleConnections ?? [];
    if (a.where.provider) return opts.scopeConnections ?? [];
    if (!a.select.label) return []; // loadConnectionProviders (id/provider)
    return opts.poolConnections ?? [];
  });
};

const CTX = {
  workspaceId: "p1",
  organizationId: "org-1",
  viewerSeesOrgRules: true,
};

// ─────────────────────────────────────────────────────────────────────────────

describe("the effective-access framing (the user's case)", () => {
  it("a granted connection BLOCKED by a rule reads `blocked`, another reads `usable`", async () => {
    // NanoClaw holds grants for gmail + github. A rule blocks it from gmail's
    // whole app. gmail must read `blocked` (attached ≠ usable), github `usable`.
    const blockGmail = simRow({
      logicalId: "block-gmail",
      name: "Block NanoClaw from gmail",
      action: "block",
      identities: [identityRow({ profileId: profileOf("agent-1") })],
      targets: [
        targetRow({
          kind: "app",
          appProvider: "gmail",
          appConnectionScope: "workspace",
        }),
      ],
    });
    armStubs({
      agent: { id: "agent-1" },
      workspaceRows: [
        blockGmail,
        simRow({
          id: "r-g1",
          logicalId: "grant-gmail",
          name: "Grant gmail",
          identities: [
            identityRow({ id: "i-g1", profileId: profileOf("agent-1") }),
          ],
          targets: [
            targetRow({
              id: "t-g1",
              kind: "connection",
              appConnectionId: "c-gmail",
            }),
          ],
        }),
        simRow({
          id: "r-g2",
          logicalId: "grant-gh",
          name: "Grant github",
          identities: [
            identityRow({ id: "i-g2", profileId: profileOf("agent-1") }),
          ],
          targets: [
            targetRow({
              id: "t-g2",
              kind: "connection",
              appConnectionId: "c-gh",
            }),
          ],
        }),
      ],
      ruleConnections: [
        { id: "c-gmail", label: "Support Gmail", provider: "gmail" },
        { id: "c-gh", label: "Repo", provider: "github" },
      ],
    });

    const result = await effectiveCredentials("agent-1", CTX);

    expect(result.mode).toBe("selective");
    const byId = new Map(result.connections.map((c) => [c.id, c]));
    expect(byId.get("c-gmail")?.status).toBe("blocked");
    expect(byId.get("c-gh")?.status).toBe("usable");
    // Granted credentials carry their granting rule as provenance.
    expect(byId.get("c-gmail")?.provenance).toMatchObject([
      { kind: "rule", rule: { logicalId: "grant-gmail" } },
    ]);
  });

  it("a connection whose tools all need approval reads `limited` (same shared rollup as the agent dialog)", async () => {
    const approveGmail = simRow({
      logicalId: "approve-gmail",
      name: "Approve all gmail",
      action: "allow",
      requireApproval: true,
      identities: [identityRow({ profileId: profileOf("agent-1") })],
      targets: [targetRow({ kind: "app", appProvider: "gmail" })],
    });
    armStubs({
      agent: { id: "agent-1" },
      workspaceRows: [
        approveGmail,
        simRow({
          id: "r-g1",
          logicalId: "grant-gmail",
          name: "Grant gmail",
          identities: [
            identityRow({ id: "i-g1", profileId: profileOf("agent-1") }),
          ],
          targets: [
            targetRow({
              id: "t-g1",
              kind: "connection",
              appConnectionId: "c-gmail",
            }),
          ],
        }),
      ],
      ruleConnections: [
        { id: "c-gmail", label: "Support Gmail", provider: "gmail" },
      ],
    });

    const result = await effectiveCredentials("agent-1", CTX);
    expect(result.connections[0]?.status).toBe("limited"); // NOT "usable"
  });

  it("a secret whose host a rule blocks reads `blocked`", async () => {
    const blockHost = simRow({
      logicalId: "block-host",
      name: "Block the API host",
      action: "block",
      identities: [identityRow({ profileId: profileOf("agent-1") })],
      targets: [
        targetRow({
          kind: "network",
          hostPattern: "api.secretco.com",
          pathPattern: "*",
        }),
      ],
    });
    armStubs({
      agent: { id: "agent-1" },
      workspaceRows: [
        blockHost,
        simRow({
          id: "r-s1",
          logicalId: "grant-s1",
          name: "Grant API_KEY",
          identities: [
            identityRow({ id: "i-s1", profileId: profileOf("agent-1") }),
          ],
          targets: [targetRow({ id: "t-s1", kind: "secret", secretId: "s1" })],
        }),
        simRow({
          id: "r-s2",
          logicalId: "grant-s2",
          name: "Grant OTHER",
          identities: [
            identityRow({ id: "i-s2", profileId: profileOf("agent-1") }),
          ],
          targets: [targetRow({ id: "t-s2", kind: "secret", secretId: "s2" })],
        }),
      ],
      ruleSecrets: [
        { id: "s1", name: "API_KEY", hostPattern: "api.secretco.com" },
        { id: "s2", name: "OTHER", hostPattern: "api.other.com" },
      ],
    });

    const result = await effectiveCredentials("agent-1", CTX);
    const byId = new Map(result.secrets.map((s) => [s.id, s]));
    expect(byId.get("s1")?.status).toBe("blocked");
    expect(byId.get("s2")?.status).toBe("usable");
  });
});

describe("the injectable set (inject_select mirror)", () => {
  it("selective: every attachment comes from a rule, EQUIPMENT included", async () => {
    // The old per-agent assignments became `source="equipment"` rules at the
    // cutover, and the gateway's `inject_select` walks them like any other. If
    // this read the DECISION set (which drops equipment) the agent's credential
    // would vanish here while the gateway still injects it.
    armStubs({
      agent: { id: "agent-1" },
      workspaceRows: [
        simRow({
          logicalId: "equip-gmail",
          name: "Gmail",
          source: "equipment",
          identities: [identityRow({ profileId: profileOf("agent-1") })],
          targets: [targetRow({ kind: "connection", appConnectionId: "c1" })],
        }),
        simRow({
          logicalId: "grant-gh",
          name: "GitHub for agent-1",
          identities: [identityRow({ profileId: profileOf("agent-1") })],
          targets: [targetRow({ kind: "connection", appConnectionId: "c2" })],
        }),
      ],
      ruleConnections: [
        { id: "c1", label: "Gmail", provider: "gmail" },
        { id: "c2", label: "Repo", provider: "github" },
      ],
    });

    const result = await effectiveCredentials("agent-1", CTX);
    expect(result.mode).toBe("selective");
    const byId = new Map(result.connections.map((c) => [c.id, c]));
    expect(byId.get("c1")?.provenance).toEqual([
      {
        kind: "rule",
        scope: "workspace",
        rule: { logicalId: "equip-gmail", name: "Gmail" },
      },
    ]);
    expect(byId.get("c2")?.provenance).toEqual([
      {
        kind: "rule",
        scope: "workspace",
        rule: { logicalId: "grant-gh", name: "GitHub for agent-1" },
      },
    ]);
    expect(byId.get("c1")?.status).toBe("usable");
    expect(byId.get("c2")?.status).toBe("usable");
  });

  it("PLANTED BAIT: an empty-identity allow rule NEVER grants a credential", async () => {
    armStubs({
      agent: { id: "agent-1" },
      workspaceRows: [
        simRow({
          logicalId: "bait",
          name: "Any-identity allow",
          identities: [],
          targets: [targetRow({ kind: "connection", appConnectionId: "cx" })],
        }),
      ],
      ruleConnections: [{ id: "cx", label: "Bait", provider: "gmail" }],
    });
    const result = await effectiveCredentials("agent-1", CTX);
    expect(result.connections).toHaveLength(0);
    expect(JSON.stringify(result)).not.toContain("cx");
  });

  it("a secretScope grant EXPANDS to each workspace secret, tagged with the rule", async () => {
    armStubs({
      agent: { id: "agent-1" },
      workspaceRows: [
        simRow({
          logicalId: "pool",
          name: "All workspace secrets",
          identities: [identityRow({ profileId: profileOf("agent-1") })],
          targets: [targetRow({ kind: "secret", secretScope: "workspace" })],
        }),
      ],
      scopeSecrets: [
        {
          id: "s1",
          name: "A",
          hostPattern: "api.a.com",
          scope: "workspace",
          workspaceId: "p1",
        },
        {
          id: "s2",
          name: "B",
          hostPattern: "api.b.com",
          scope: "workspace",
          workspaceId: "p1",
        },
      ],
    });
    const result = await effectiveCredentials("agent-1", CTX);
    expect(result.secrets.map((s) => s.id).sort()).toEqual(["s1", "s2"]);
    expect(result.secrets[0]?.provenance).toEqual([
      {
        kind: "rule",
        scope: "workspace",
        rule: { logicalId: "pool", name: "All workspace secrets" },
      },
    ]);
  });
});

describe("fencing + redaction", () => {
  it("a foreign agent is NOT FOUND via the fenced where", async () => {
    armStubs({ agent: null });
    await expect(effectiveCredentials("foreign", CTX)).rejects.toThrow(
      "Agent not found",
    );
    const call = state.calls.find((c) => c.model === "agent");
    expect((call?.args as { where: unknown }).where).toEqual({
      id: "foreign",
      workspaceId: "p1",
    });
  });

  it("CROSS-ORG BAIT: a rule-named foreign secret resolves to nothing", async () => {
    armStubs({
      agent: { id: "agent-1" },
      workspaceRows: [
        simRow({
          logicalId: "evil",
          name: "Names a foreign secret",
          identities: [identityRow({ profileId: profileOf("agent-1") })],
          targets: [targetRow({ kind: "secret", secretId: "foreign-secret" })],
        }),
      ],
      ruleSecrets: [], // the fenced id-in resolve returns nothing
    });
    const result = await effectiveCredentials("agent-1", CTX);
    expect(result.secrets).toHaveLength(0);
    // the resolve carried the vault fence: the vault's own, and only the
    // organization's shared with it (none here).
    const resolve = state.calls.filter(
      (c) =>
        c.model === "secret" &&
        (c.args as { where: { id?: unknown } }).where.id,
    )[0];
    expect((resolve?.args as { where: unknown }).where).toEqual({
      deletedAt: null,
      id: { in: ["foreign-secret"] },
      OR: [
        { workspaceId: "p1" },
        { organizationId: "org-1", scope: "organization", id: { in: [] } },
      ],
    });
  });

  const BAIT = "SECRET-ORG-RULE-NAME-BAIT";
  const orgGrant = (logicalId: string, name: string) =>
    simRow({
      id: logicalId,
      scope: "organization",
      workspaceId: null,
      organizationId: "org-1",
      logicalId,
      name,
      identities: [
        identityRow({ id: logicalId, profileId: profileOf("agent-1") }),
      ],
      targets: [
        targetRow({ id: logicalId, kind: "connection", appConnectionId: "c1" }),
      ],
    });

  it("a non-admin sees ONE redacted marker for multiple org grants (no name, no count)", async () => {
    armStubs({
      agent: { id: "agent-1" },
      // c1 is named by BOTH org rules — the fenced id-in resolve returns it once
      // and the two org grants must collapse to a single redacted marker.
      ruleConnections: [{ id: "c1", label: "Gmail", provider: "gmail" }],
      orgRows: [orgGrant("org-a", BAIT), orgGrant("org-b", `${BAIT}-2`)],
    });
    const result = await effectiveCredentials("agent-1", {
      ...CTX,
      viewerSeesOrgRules: false,
    });
    expect(result.connections[0]?.provenance).toEqual([
      { kind: "rule", scope: "organization", redacted: true },
    ]);
    const json = JSON.stringify(result);
    expect(json).not.toContain(BAIT);
    expect(json).not.toContain("org-a");
    expect(json).not.toContain("org-b");
  });

  // c1 is reached by two org grants and two workspace grants; "ws-a" names it
  // twice (directly and through its provider pool), and s1 is named by an org
  // and a workspace grant. Provenance order is grant order: rule-named ids
  // first, then pool expansions.
  const mixedGrants = () => ({
    agent: { id: "agent-1" },
    orgRows: [
      orgGrant("org-a", BAIT),
      simRow({
        id: "org-b",
        scope: "organization",
        workspaceId: null,
        organizationId: "org-1",
        logicalId: "org-b",
        name: `${BAIT}-2`,
        identities: [
          identityRow({ id: "org-b", profileId: profileOf("agent-1") }),
        ],
        targets: [
          targetRow({
            id: "org-b-c",
            kind: "connection",
            appConnectionId: "c1",
          }),
          targetRow({ id: "org-b-s", kind: "secret", secretId: "s1" }),
        ],
      }),
    ],
    workspaceRows: [
      simRow({
        id: "ws-a",
        logicalId: "ws-a",
        name: "Workspace grant A",
        identities: [
          identityRow({ id: "ws-a", profileId: profileOf("agent-1") }),
        ],
        targets: [
          targetRow({
            id: "ws-a-c",
            kind: "connection",
            appConnectionId: "c1",
          }),
          targetRow({
            id: "ws-a-p",
            kind: "app",
            appProvider: "gmail",
            appConnectionScope: "workspace",
          }),
          targetRow({ id: "ws-a-s", kind: "secret", secretId: "s1" }),
        ],
      }),
      simRow({
        id: "ws-b",
        logicalId: "ws-b",
        name: "Workspace grant B",
        identities: [
          identityRow({ id: "ws-b", profileId: profileOf("agent-1") }),
        ],
        targets: [
          targetRow({
            id: "ws-b-c",
            kind: "connection",
            appConnectionId: "c1",
          }),
        ],
      }),
    ],
    ruleConnections: [{ id: "c1", label: "Gmail", provider: "gmail" }],
    scopeConnections: [
      {
        id: "c1",
        label: "Gmail",
        provider: "gmail",
        scope: "workspace",
        workspaceId: "p1",
      },
    ],
    ruleSecrets: [{ id: "s1", name: "Key", hostPattern: "api.example.com" }],
  });

  it("a non-admin sees ONE marker first, then each workspace grant once, per credential", async () => {
    armStubs(mixedGrants());
    const result = await effectiveCredentials("agent-1", {
      ...CTX,
      viewerSeesOrgRules: false,
    });
    expect(result.connections.map((c) => [c.id, c.provenance])).toEqual([
      [
        "c1",
        [
          { kind: "rule", scope: "organization", redacted: true },
          {
            kind: "rule",
            scope: "workspace",
            rule: { logicalId: "ws-a", name: "Workspace grant A" },
          },
          {
            kind: "rule",
            scope: "workspace",
            rule: { logicalId: "ws-b", name: "Workspace grant B" },
          },
        ],
      ],
    ]);
    expect(result.secrets.map((s) => [s.id, s.provenance])).toEqual([
      [
        "s1",
        [
          { kind: "rule", scope: "organization", redacted: true },
          {
            kind: "rule",
            scope: "workspace",
            rule: { logicalId: "ws-a", name: "Workspace grant A" },
          },
        ],
      ],
    ]);
    expect(JSON.stringify(result)).not.toContain(BAIT);
  });

  it("an org-admin sees every grant once, in grant order, per credential", async () => {
    armStubs(mixedGrants());
    const result = await effectiveCredentials("agent-1", CTX);
    expect(result.connections.map((c) => [c.id, c.provenance])).toEqual([
      [
        "c1",
        [
          {
            kind: "rule",
            scope: "organization",
            rule: { logicalId: "org-a", name: BAIT },
          },
          {
            kind: "rule",
            scope: "organization",
            rule: { logicalId: "org-b", name: `${BAIT}-2` },
          },
          {
            kind: "rule",
            scope: "workspace",
            rule: { logicalId: "ws-a", name: "Workspace grant A" },
          },
          {
            kind: "rule",
            scope: "workspace",
            rule: { logicalId: "ws-b", name: "Workspace grant B" },
          },
        ],
      ],
    ]);
    expect(result.secrets.map((s) => [s.id, s.provenance])).toEqual([
      [
        "s1",
        [
          {
            kind: "rule",
            scope: "organization",
            rule: { logicalId: "org-b", name: `${BAIT}-2` },
          },
          {
            kind: "rule",
            scope: "workspace",
            rule: { logicalId: "ws-a", name: "Workspace grant A" },
          },
        ],
      ],
    ]);
  });

  it("the redacted marker keeps its place when a workspace grant comes first", async () => {
    // The workspace rule names c1 directly; the org rule reaches it only through
    // its provider pool, which expands after the rule-named ids.
    armStubs({
      agent: { id: "agent-1" },
      orgRows: [
        simRow({
          id: "org-pool",
          scope: "organization",
          workspaceId: null,
          organizationId: "org-1",
          logicalId: "org-pool",
          name: BAIT,
          identities: [
            identityRow({ id: "org-pool", profileId: profileOf("agent-1") }),
          ],
          targets: [
            targetRow({
              id: "org-pool",
              kind: "app",
              appProvider: "gmail",
              appConnectionScope: "workspace",
            }),
          ],
        }),
      ],
      workspaceRows: [
        simRow({
          id: "ws-a",
          logicalId: "ws-a",
          name: "Workspace grant A",
          identities: [
            identityRow({ id: "ws-a", profileId: profileOf("agent-1") }),
          ],
          targets: [
            targetRow({
              id: "ws-a",
              kind: "connection",
              appConnectionId: "c1",
            }),
          ],
        }),
      ],
      ruleConnections: [{ id: "c1", label: "Gmail", provider: "gmail" }],
      scopeConnections: [
        {
          id: "c1",
          label: "Gmail",
          provider: "gmail",
          scope: "workspace",
          workspaceId: "p1",
        },
      ],
    });
    const result = await effectiveCredentials("agent-1", {
      ...CTX,
      viewerSeesOrgRules: false,
    });
    expect(result.connections[0]?.provenance).toEqual([
      {
        kind: "rule",
        scope: "workspace",
        rule: { logicalId: "ws-a", name: "Workspace grant A" },
      },
      { kind: "rule", scope: "organization", redacted: true },
    ]);
  });

  it("an org-admin sees the named org grant (the bait is non-vacuous)", async () => {
    armStubs({
      agent: { id: "agent-1" },
      ruleConnections: [{ id: "c1", label: "Gmail", provider: "gmail" }],
      orgRows: [orgGrant("org-a", BAIT)],
    });
    const result = await effectiveCredentials("agent-1", CTX);
    expect(result.connections[0]?.provenance).toContainEqual({
      kind: "rule",
      scope: "organization",
      rule: { logicalId: "org-a", name: BAIT },
    });
  });
});

describe("item permissions on keys that share a host", () => {
  const KEYS: SecretRow[] = [
    { id: "s1", name: "KEY_A", hostPattern: "httpbin.org" },
    { id: "s2", name: "KEY_B", hostPattern: "httpbin.org" },
  ];
  const permission = (
    secretId: string,
    priority: number,
    level: "allow" | "ask" | "never",
  ): SimRuleRow =>
    simRow({
      id: `r-${secretId}`,
      logicalId: `perm-${secretId}`,
      name: `Permission ${secretId}`,
      source: "permission",
      priority,
      action: level === "never" ? "block" : "allow",
      requireApproval: level === "ask",
      identities: [
        identityRow({ id: `i-${secretId}`, profileId: profileOf("agent-1") }),
      ],
      targets: [targetRow({ id: `t-${secretId}`, kind: "secret", secretId })],
    });

  // The never key is not handed to the agent, so it cannot refuse the
  // allow key, whichever was written first (the gateway's own law).
  it.each([
    ["never written first", 1, 2],
    ["allow written first", 2, 1],
  ])("a never sibling does not block an allow key (%s)", async (_, n, a) => {
    armStubs({
      agent: { id: "agent-1" },
      workspaceRows: [
        permission("s2", n, "never"),
        permission("s1", a, "allow"),
      ],
      ruleSecrets: [KEYS[0]!],
      hostSecrets: KEYS,
    });
    const result = await effectiveCredentials("agent-1", CTX);
    expect(result.secrets.map((s) => [s.id, s.status])).toEqual([
      ["s1", "usable"],
    ]);
  });
});
