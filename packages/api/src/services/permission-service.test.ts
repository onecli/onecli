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
      notGranted: [],
      ungranted: [],
      grantSetAtApp: false,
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
      notGranted: [],
      ungranted: [],
      grantSetAtApp: false,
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
      granted: true,
      usable: true,
      meets: "ask",
      fallsTo: "otherReads",
    });
    expect(byTool.get("create_pull")?.level).toBe("allow");
    expect(byTool.get("create_pull")?.class).toBe("write");
  });

  // monday's queries are one `POST /v2` to the gateway: a row on any of them
  // decides them all, the strictest first, and before the service's own row.
  it("says the level a call meets when tools share a request", () => {
    const own = { kind: "connection", appConnectionId: "c1" };
    const meets = (rules: PermissionRuleRow[]) => {
      const { tools } = servicePermissionsFrom(
        { ...GITHUB, provider: "monday" },
        rules,
      );
      const of = (id: string) => tools.find(({ tool }) => tool === id);
      return [of("query_boards"), of("mutate_boards")].map((tool) => [
        tool?.level,
        tool?.meets,
      ]);
    };
    const users = { ...own, appTools: ["query_users"] };
    const docs = { ...own, appTools: ["query_docs"] };
    // A mutation is another request: it keeps the service's level.
    expect(
      meets([rule("block", false, users), rule("allow", false, own)]),
    ).toEqual([
      ["allow", "never"],
      ["allow", "allow"],
    ]);
    expect(
      meets([
        rule("allow", true, docs),
        rule("allow", false, users),
        rule("block", false, own),
      ]),
    ).toEqual([
      ["never", "ask"],
      ["never", "never"],
    ]);
    expect(meets([rule("allow", false, own)])).toEqual([
      ["allow", "allow"],
      ["allow", "allow"],
    ]);
  });

  // What a tool does is not how it is sent: a search or a clone reads, and is
  // a POST, so "other reads" (GET, HEAD) is not what decides it.
  it("says which level a tool with none of its own falls to, by its method", () => {
    const perms = (provider: string) =>
      servicePermissionsFrom({ ...GITHUB, provider }, [
        rule("block", false, {
          kind: "connection",
          appConnectionId: "c1",
          method: "GET,HEAD",
        }),
        rule("allow", false, { kind: "connection", appConnectionId: "c1" }),
      ]).tools;
    const of = (provider: string, tool: string) =>
      perms(provider).find((t) => t.tool === tool);
    expect(of("github", "get_repo")).toMatchObject({
      class: "read",
      fallsTo: "otherReads",
      level: "never",
    });
    expect(of("onyx", "search")).toMatchObject({
      class: "read",
      fallsTo: "otherWrites",
      level: "allow",
    });
    // Sent both ways: the stricter of the two.
    expect(of("posthog", "run_query")).toMatchObject({
      class: "read",
      fallsTo: "service",
      level: "never",
    });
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

  describe("a connection that was not given every permission", () => {
    const G = "https://www.googleapis.com/auth/";
    const allowAll = [
      rule("allow", false, { kind: "connection", appConnectionId: "c9" }),
    ];
    const gmail = (scopes?: string[]) =>
      servicePermissionsFrom(
        { table: "connection", id: "c9", provider: "gmail", scopes },
        allowAll,
      );

    it("marks the tools it cannot use, and keeps their level", () => {
      const perms = gmail(["openid", `${G}gmail.send`]);
      const usable = perms.tools.filter((t) => t.granted).map((t) => t.tool);
      expect(usable).toEqual(["send_email"]);
      // The level is what the vault's rules say, whatever was given: it is
      // there again when the permission is.
      expect(perms.tools.every((t) => t.level === "allow")).toBe(true);
    });

    it("says when the sign-in has nothing to tick, so the permissions are added at the app", () => {
      const of = (provider: string) =>
        servicePermissionsFrom(
          { table: "connection", id: "c9", provider, scopes: [] },
          allowAll,
        ).grantSetAtApp;
      for (const provider of ["zoom", "monday", "attio", "github-app"])
        expect(of(provider), provider).toBe(true);
      // Their sign-in asks, or offers, each permission.
      for (const provider of ["gmail", "github", "hubspot", "aws"])
        expect(of(provider), provider).toBe(false);
    });

    it("names the permissions that were not given, in the app's words", () => {
      expect(
        gmail(["openid", `${G}gmail.send`]).notGranted.map(
          ({ scope, name, description }) => ({ scope, name, description }),
        ),
      ).toEqual([
        {
          scope: `${G}gmail.readonly`,
          name: "Read emails",
          description: "View your email messages and settings",
        },
        {
          scope: `${G}gmail.modify`,
          name: "Manage emails",
          description: "Read, draft, and organize email and labels",
        },
      ]);
    });

    it("says which tools each missing permission would add", () => {
      const [manage, send] = gmail(["openid", `${G}gmail.readonly`]).notGranted;
      expect(send).toMatchObject({
        name: "Send emails",
        tools: ["send_email"],
      });
      expect(manage?.name).toBe("Manage emails");
      // Sending works with either, so it is under both.
      expect(manage?.tools).toContain("send_email");
      expect(manage?.tools).toContain("create_draft");
      expect(manage?.tools).toContain("trash_message");
      // Reading was given: no tool that reads waits on anything.
      expect(manage?.tools).not.toContain("get_message");
    });

    it("says which side a connection was given nothing for", () => {
      const ungranted = (scopes: string[]) =>
        summarize(gmail(scopes), "gmail").ungranted;
      expect(ungranted(["openid"])).toEqual(["read", "write"]);
      expect(ungranted([`${G}gmail.readonly`])).toEqual(["write"]);
      expect(ungranted([`${G}gmail.send`])).toEqual(["read"]);
      expect(ungranted([`${G}gmail.modify`])).toEqual([]);
      // A grant that is not known hides nothing.
      expect(ungranted([])).toEqual([]);
    });

    it("says from the summary alone that something is missing", () => {
      const missing = (scopes: string[]) =>
        summarize(gmail(scopes), "gmail").missingPermissions;
      expect(missing(["openid"])).toBe(true);
      expect(missing([`${G}gmail.send`])).toBe(true);
      expect(
        missing([`${G}gmail.readonly`, `${G}gmail.modify`, `${G}gmail.send`]),
      ).toBe(false);
      expect(missing([])).toBe(false);
    });

    it("counts only the tools it can use", () => {
      const summary = summarize(gmail(["openid", `${G}gmail.send`]), "gmail");
      expect(summary.allow).toBe(1);
      expect(summary.read).toEqual({ allow: 0, ask: 0, never: 0 });
      expect(summary.write).toEqual({ allow: 1, ask: 0, never: 0 });
    });

    it("holds every tool once every permission is given", () => {
      const perms = gmail([
        "openid",
        `${G}gmail.readonly`,
        `${G}gmail.modify`,
        `${G}gmail.send`,
      ]);
      expect(perms.tools.every((t) => t.granted)).toBe(true);
      expect(perms.notGranted).toEqual([]);
    });

    it("read without the grant (a write, a check): every tool, nothing named", () => {
      const perms = gmail();
      expect(perms.tools.every((t) => t.granted)).toBe(true);
      expect(perms.notGranted).toEqual([]);
    });

    it("a key has nothing to be given", () => {
      expect(servicePermissionsFrom(SECRET, []).notGranted).toEqual([]);
    });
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
            granted: true,
            usable: true,
            meets: "allow",
            fallsTo: "otherReads",
          },
          {
            tool: "b",
            name: "b",
            description: "",
            class: "write",
            level: "ask",
            granted: true,
            usable: true,
            meets: "ask",
            fallsTo: "otherWrites",
          },
          {
            tool: "c",
            name: "c",
            description: "",
            class: "write",
            level: "ask",
            granted: true,
            usable: true,
            meets: "ask",
            fallsTo: "otherWrites",
          },
          {
            tool: "d",
            name: "d",
            description: "",
            class: "write",
            level: "never",
            granted: true,
            usable: true,
            meets: "never",
            fallsTo: "otherWrites",
          },
          {
            tool: "e",
            name: "e",
            description: "",
            class: "read",
            level: null,
            granted: true,
            usable: true,
            meets: null,
            fallsTo: "otherReads",
          },
        ],
        notGranted: [],
        ungranted: [],
        grantSetAtApp: false,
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
      ungranted: [],
      missingPermissions: false,
    });
  });

  /** What was read of a service with one level and no tool listed. */
  const plain = (level: PermissionLevel): ServicePermissions => ({
    service: level,
    otherReads: level,
    otherWrites: level,
    otherSplit: false,
    tools: [],
    notGranted: [],
    ungranted: [],
    grantSetAtApp: false,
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
      ungranted: [],
      missingPermissions: false,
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
