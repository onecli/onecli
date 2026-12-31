import { describe, expect, it } from "vitest";
import type { Prisma } from "@onecli/db";
import {
  getAppPermissionDefinitions,
  registerAppPermission,
} from "../apps/app-permissions";
import {
  appDefaultWrite,
  servicePermissionsFrom,
  levelOfRule,
  summarize,
  toolClassesOf,
  writeServicePermissionsInTx,
} from "./permission-service";
import type {
  PermissionLevel,
  PermissionRuleRow,
  ServicePermissions,
} from "./permission-service";

const SECRET = { table: "secret", id: "s1" } as const;
const GITHUB = { table: "connection", id: "c1", provider: "github" } as const;

const rule = (
  action: string,
  requireApproval: boolean,
  target: Partial<PermissionRuleRow["targets"][number]>,
): PermissionRuleRow => ({
  action,
  requireApproval,
  targets: [
    {
      kind: "secret",
      secretId: null,
      appConnectionId: null,
      appTools: [],
      ...target,
    },
  ],
});

describe("levelOfRule", () => {
  it("maps the rule columns onto the three levels", () => {
    expect(levelOfRule({ action: "allow", requireApproval: false })).toBe(
      "allow",
    );
    expect(levelOfRule({ action: "allow", requireApproval: true })).toBe("ask");
    expect(levelOfRule({ action: "block", requireApproval: false })).toBe(
      "never",
    );
    expect(levelOfRule({ action: "block", requireApproval: true })).toBe(
      "never",
    );
  });

  it("reads an unknown action as unset, never as allowed", () => {
    expect(levelOfRule({ action: "rate_limit", requireApproval: false })).toBe(
      null,
    );
  });
});

describe("servicePermissionsFrom", () => {
  it("reads null for a service with no rule (before the move), never a default", () => {
    expect(servicePermissionsFrom(SECRET, [])).toEqual({
      service: null,
      otherReads: null,
      otherWrites: null,
      otherSplit: false,
      tools: [],
    });
    const app = servicePermissionsFrom(GITHUB, []);
    expect(app.service).toBeNull();
    expect(app.tools.length).toBeGreaterThan(0);
    expect(app.tools.every((t) => t.level === null)).toBe(true);
  });

  it("takes a secret's switch from the first rule that targets it", () => {
    const rules = [
      rule("block", false, { secretId: "other" }),
      rule("allow", true, { secretId: "s1" }),
      rule("allow", false, { secretId: "s1" }),
    ];
    expect(servicePermissionsFrom(SECRET, rules)).toEqual({
      service: "ask",
      otherReads: "ask",
      otherWrites: "ask",
      otherSplit: false,
      tools: [],
    });
  });

  it("ignores a rule on another kind of target with the same id", () => {
    const rules = [
      rule("block", false, { kind: "connection", appConnectionId: "s1" }),
    ];
    expect(servicePermissionsFrom(SECRET, rules).service).toBeNull();
  });

  it("gives every tool the app switch, then tool rules override it", () => {
    const rules = [
      rule("allow", true, {
        kind: "connection",
        appConnectionId: "c1",
        appTools: ["get_repo"],
      }),
      rule("allow", false, { kind: "connection", appConnectionId: "c1" }),
    ];
    const perms = servicePermissionsFrom(GITHUB, rules);
    expect(perms.service).toBe("allow");
    const byTool = new Map(perms.tools.map((t) => [t.tool, t]));
    expect(byTool.get("get_repo")).toEqual({
      tool: "get_repo",
      name: "Read repository",
      description: "Get repository details, files, and metadata",
      class: "read",
      level: "ask",
    });
    expect(byTool.get("create_pull")?.level).toBe("allow");
    expect(byTool.get("create_pull")?.class).toBe("write");
  });

  it("a never base: its own tool rows win, every other tool is never", () => {
    const rules = [
      rule("allow", false, {
        kind: "connection",
        appConnectionId: "c1",
        appTools: ["get_repo"],
      }),
      rule("block", false, { kind: "connection", appConnectionId: "c1" }),
    ];
    const perms = servicePermissionsFrom(GITHUB, rules);
    expect(perms.service).toBe("never");
    expect(perms.tools.find((t) => t.tool === "get_repo")?.level).toBe("allow");
    expect(
      perms.tools
        .filter((t) => t.tool !== "get_repo")
        .every((t) => t.level === "never"),
    ).toBe(true);
  });

  it("a never base with no tool rows is the switch off: never on every tool", () => {
    const rules = [
      rule("block", false, { kind: "connection", appConnectionId: "c1" }),
    ];
    const perms = servicePermissionsFrom(GITHUB, rules);
    expect(perms.tools.every((t) => t.level === "never")).toBe(true);
  });

  it("leaves out a tool the catalog no longer lists", () => {
    const rules = [
      rule("allow", false, {
        kind: "connection",
        appConnectionId: "c1",
        appTools: ["gone_tool"],
      }),
    ];
    const perms = servicePermissionsFrom(GITHUB, rules);
    expect(perms.tools.some((t) => t.tool === "gone_tool")).toBe(false);
  });

  it("an app with no catalog has no tool rows", () => {
    expect(
      servicePermissionsFrom(
        { table: "connection", id: "c1", provider: "no-such-app" },
        [],
      ).tools,
    ).toEqual([]);
  });
});

describe("toolClassesOf", () => {
  it("classes a catalog's tools as read or write", () => {
    const classes = toolClassesOf("github");
    expect(classes.get("get_repo")).toBe("read");
    expect(classes.get("create_pull")).toBe("write");
  });
});

describe("appDefaultWrite", () => {
  const tool = (id: string) => ({
    id,
    name: id,
    description: id,
    hostPattern: "api.default-probe.test",
    pathPattern: `/${id}`,
    method: "GET",
  });
  registerAppPermission({
    provider: "default-probe",
    groups: [
      { category: "read", tools: [tool("look"), tool("both"), tool("list")] },
      { category: "write", tools: [tool("change"), tool("both")] },
    ],
  });

  it("allows every tool by name, reads and writes alike", () => {
    // A tool in both classes is listed once. Anything no tool describes
    // falls to the service's level, also allow.
    expect(appDefaultWrite("default-probe")).toEqual({
      service: "allow",
      tools: [
        { tool: "look", level: "allow" },
        { tool: "both", level: "allow" },
        { tool: "list", level: "allow" },
        { tool: "change", level: "allow" },
      ],
    });
  });

  it("holds no ask, so it never needs the plan gate", () => {
    for (const { provider } of getAppPermissionDefinitions()) {
      const write = appDefaultWrite(provider);
      expect(
        [write.service, ...write.tools.map((t) => t.level)],
        provider,
      ).toEqual(write.tools.map(() => "allow").concat("allow"));
    }
  });

  it("gives an app with no catalog the service's level alone", () => {
    expect(appDefaultWrite("no-such-app")).toEqual({
      service: "allow",
      tools: [],
    });
  });

  it("names every tool of a real catalog, all allowed", () => {
    const write = appDefaultWrite("attio");
    const classes = toolClassesOf("attio");
    expect(classes.size).toBeGreaterThan(0);
    expect(write.tools).toEqual(
      [...classes].map(([tool]) => ({ tool, level: "allow" })),
    );
  });

  it("names every tool of every catalog, and allows each", () => {
    // The default allows everything, but must still name every tool the
    // catalog lists so a later "ask" on one shows a card that names it.
    const catalogs = getAppPermissionDefinitions().filter(
      (def) => def.provider !== "default-probe",
    );
    expect(catalogs.length).toBeGreaterThan(50);
    for (const { provider } of catalogs) {
      const now = appDefaultWrite(provider);
      const classes = toolClassesOf(provider);
      expect(
        now.tools.map((t) => t.tool),
        provider,
      ).toEqual([...classes.keys()]);
      expect(
        now.tools.every((t) => t.level === "allow"),
        provider,
      ).toBe(true);
    }
  });
});

describe("summarize", () => {
  it("counts the tools per level and keeps the service's switch", () => {
    expect(
      summarize({
        service: "ask",
        otherReads: "ask",
        otherWrites: "allow",
        otherSplit: true,
        tools: [
          {
            tool: "a",
            name: "a",
            description: "",
            class: "read",
            level: "allow",
          },
          {
            tool: "b",
            name: "b",
            description: "",
            class: "write",
            level: "ask",
          },
          {
            tool: "c",
            name: "c",
            description: "",
            class: "write",
            level: "ask",
          },
          {
            tool: "d",
            name: "d",
            description: "",
            class: "write",
            level: "never",
          },
          { tool: "e", name: "e", description: "", class: "read", level: null },
        ],
      }),
    ).toEqual({
      service: "ask",
      otherReads: "ask",
      otherWrites: "allow",
      exhaustive: false,
      allow: 1,
      ask: 2,
      never: 1,
      read: { allow: 1, ask: 0, never: 0 },
      write: { allow: 0, ask: 2, never: 1 },
    });
  });

  /** What was read of a service with one level and no tool listed. */
  const plain = (level: PermissionLevel): ServicePermissions => ({
    service: level,
    otherReads: level,
    otherWrites: level,
    otherSplit: false,
    tools: [],
  });

  it("says when an app's tools are every request it can make", () => {
    const of = (provider: string) =>
      summarize(plain("allow"), provider).exhaustive;
    expect(of("postgres")).toBe(true);
    expect(of("github")).toBe(false);
  });

  it("counts nothing by class for a key, which has no tools", () => {
    expect(summarize(plain("ask"))).toEqual({
      service: "ask",
      otherReads: "ask",
      otherWrites: "ask",
      exhaustive: false,
      allow: 0,
      ask: 0,
      never: 0,
      read: { allow: 0, ask: 0, never: 0 },
      write: { allow: 0, ask: 0, never: 0 },
    });
  });
});

describe("writeServicePermissionsInTx", () => {
  const fakeTx = () => {
    const calls: { model: string; data: Record<string, unknown>[] }[] = [];
    const batch = (model: string) => ({
      createMany: async ({ data }: { data: Record<string, unknown>[] }) => {
        calls.push({ model, data });
        return { count: data.length };
      },
    });
    const tx = {
      accessProfileVault: { findFirst: async () => ({ profileId: "p1" }) },
      policyRuleV2: {
        ...batch("rule"),
        aggregate: async () => ({ _max: { priority: 7 } }),
      },
      policyRuleIdentity: batch("identity"),
      policyRuleTarget: batch("target"),
    };
    return { calls, tx: tx as unknown as Prisma.TransactionClient };
  };

  it("writes every row in one insert per table", async () => {
    const { calls, tx } = fakeTx();
    await writeServicePermissionsInTx(
      tx,
      "org-1",
      "vault-1",
      GITHUB,
      {
        service: "ask",
        tools: [
          { tool: "a", level: "allow" },
          { tool: "b", level: "never" },
        ],
      },
      "user-1",
    );
    expect(calls.map((c) => [c.model, c.data.length])).toEqual([
      ["rule", 3],
      ["identity", 3],
      ["target", 3],
    ]);
    const [rules, identities, targets] = calls.map((c) => c.data);
    // Tool rows first, the stricter level before the looser, then the
    // service's own switch, after the tail.
    expect(
      rules?.map((r) => [r.priority, r.action, r.requireApproval]),
    ).toEqual([
      [8, "block", false],
      [9, "allow", false],
      [10, "allow", true],
    ]);
    const ids = rules?.map((r) => r.id);
    expect(new Set(ids).size).toBe(3);
    expect(identities?.map((i) => [i.ruleId, i.profileId])).toEqual(
      ids?.map((id) => [id, "p1"]),
    );
    // No method on any row: other reads and other writes are one level.
    expect(targets?.map((t) => [t.ruleId, t.appTools, t.method])).toEqual([
      [ids?.[0], ["b"], null],
      [ids?.[1], ["a"], null],
      [ids?.[2], [], null],
    ]);
    expect(rules?.map((r) => r.name)).toEqual([
      "Permission b",
      "Permission a",
      "Permission",
    ]);
  });

  it("writes nothing for an empty write", async () => {
    const { calls, tx } = fakeTx();
    await writeServicePermissionsInTx(
      tx,
      "org-1",
      "vault-1",
      SECRET,
      { service: null, tools: [] },
      null,
    );
    expect(calls).toEqual([]);
  });
});
