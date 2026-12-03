import { randomBytes } from "node:crypto";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { holdVaultLock } from "../testing/hold-vault-lock.js";
import { API_LANE_ENV } from "../testing/lane-invariant.js";
import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * A newly connected app's default permission, on REAL PostgreSQL.
 *
 * Connecting an app in a vault that has an access record writes "everything
 * allowed" for it (the item and every tool of its catalog), in the same
 * transaction as the connection row, and publishes the vault. Read back here
 * through the reader the gateway mirrors (`loadVaultPermissionRules`, the
 * newest published generation), never from the draft.
 *
 *   - the default right after connect, with no PUT;
 *   - the plan gate is not asked: the default holds nothing for approval,
 *     so a refusing or broken gate neither changes nor stops the connect;
 *   - one transaction: a default that cannot be written leaves no row;
 *   - a vault with no access record, and an organization connection, get
 *     the row alone;
 *   - add-only: a reconnect writes nothing and what was set stays;
 *   - no rule names an agent, and every rule is on the vault's record;
 *   - the GitHub installation connect, which runs its own transaction;
 *   - the connecting agent's grant, kept, does not rewrite the default.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Connections = typeof import("./connection-service");
type Permissions = typeof import("./permission-service");
type Gate = import("../providers").RuleActionGate;

let db: Db;
let connections: Connections;
let permissions: Permissions;

const P = "appdef-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const VAULT = `${P}vault`;
const BARE = `${P}bare`;
const USER = `${P}user`;
const AGENT = `${P}agent`;

const CREDS = { access_token: "tok-app-default" };
// The gateway's door for the api: an address and a secret of 32 characters
// or more. Built here so no key-shaped literal sits in the file.
const GATEWAY = "http://gateway.appdef.test";
const DOOR_SECRET = `${P}door-secret-`.repeat(3);

const reset = async () => {
  const vaults = [VAULT, BARE];
  await db.auditLog.deleteMany({ where: { workspaceId: { in: vaults } } });
  await db.policyRuleV2.deleteMany({
    where: {
      OR: [{ workspaceId: { in: vaults } }, { organizationId: ORG }],
    },
  });
  await db.agentProfile.deleteMany({ where: { organizationId: ORG } });
  await db.agent.deleteMany({ where: { workspaceId: { in: vaults } } });
  await db.appConnection.deleteMany({
    where: {
      OR: [{ workspaceId: { in: vaults } }, { organizationId: ORG }],
    },
  });
  await db.secret.deleteMany({ where: { workspaceId: { in: vaults } } });
  await db.workspace.deleteMany({ where: { id: { in: vaults } } });
  await db.accessProfile.deleteMany({ where: { organizationId: ORG } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: { in: [ORG, OTHER_ORG] } } });
  await db.user.deleteMany({ where: { id: USER } });
};

/** The vault's live rules, newest published generation, in priority order. */
const liveRules = async (vaultId = VAULT) => {
  const max = await db.policyRuleV2.aggregate({
    where: { workspaceId: vaultId, status: "published" },
    _max: { generation: true },
  });
  return db.policyRuleV2.findMany({
    where: {
      workspaceId: vaultId,
      status: "published",
      generation: max._max.generation ?? -1,
      source: "permission",
    },
    include: { identities: true, targets: true },
    orderBy: [{ priority: "asc" }, { id: "asc" }],
  });
};

const generationOf = async (vaultId = VAULT) =>
  (
    await db.policyRuleV2.aggregate({
      where: { workspaceId: vaultId, status: "published" },
      _max: { generation: true },
    })
  )._max.generation ?? null;

const ruleCount = (vaultId: string) =>
  db.policyRuleV2.count({ where: { workspaceId: vaultId } });

/** The tools a live rule holds for approval under their own name. */
const namedAsk = (
  rules: Awaited<ReturnType<typeof liveRules>>,
  connectionId: string,
): string[] =>
  rules
    .filter((r) => r.requireApproval)
    .flatMap((r) =>
      r.targets.flatMap((t) =>
        t.appConnectionId === connectionId ? t.appTools : [],
      ),
    );

const writeToolsOf = (provider: string): string[] =>
  [...permissions.toolClassesOf(provider)]
    .filter(([, c]) => c === "write")
    .map(([t]) => t);

/** The tools a live rule names for the connection, whatever its level. */
const namedTools = (
  rules: Awaited<ReturnType<typeof liveRules>>,
  connectionId: string,
): string[] =>
  rules.flatMap((r) =>
    r.targets.flatMap((t) =>
      t.appConnectionId === connectionId ? t.appTools : [],
    ),
  );

/** Every level the default writes: the item's and each tool's. */
const ALL_ALLOW = { item: "allow", read: ["allow"], write: ["allow"] };

/**
 * Puts an app in the shape the default had before everything was allowed:
 * reads allowed, the item and each write tool held for approval under its
 * own name. The "Always allow" tests below need a held tool to flip.
 */
const holdWrites = async (connection: { id: string; provider: string }) => {
  const item = { table: "connection" as const, ...connection };
  await permissions.withVaultPolicyTx(VAULT, USER, async (tx) => {
    await permissions.deleteItemPermissionsInTx(tx, VAULT, item);
    await permissions.writeItemPermissionsInTx(
      tx,
      ORG,
      VAULT,
      item,
      {
        item: "ask",
        tools: [...permissions.toolClassesOf(connection.provider)].map(
          ([tool, c]) => ({ tool, level: c === "read" ? "allow" : "ask" }),
        ),
      },
      USER,
    );
  });
};

/** What the item reads as, through the reader the gateway mirrors. */
const read = async (connection: { id: string; provider: string }) =>
  permissions.itemPermissionsFrom(
    { table: "connection", ...connection },
    await permissions.loadVaultPermissionRules(ORG, VAULT),
  );

const levelsByClass = (p: Awaited<ReturnType<typeof read>>) => ({
  item: p.item,
  read: [
    ...new Set(p.tools.filter((t) => t.class === "read").map((t) => t.level)),
  ],
  write: [
    ...new Set(p.tools.filter((t) => t.class === "write").map((t) => t.level)),
  ],
});

const useGate = async (gate: Gate | null) => {
  (await import("../providers")).initRuleActionGate(gate);
};

/** A gate that refuses a write that needs approval, as a plan could. */
const refusingGate = () => {
  const asked: string[][] = [];
  const gate: Gate = {
    assertAllowed: async (_scope, actions) => {
      asked.push(actions);
      if (actions.includes("manual_approval")) {
        const { ServiceError } = await import("./errors");
        throw new ServiceError("FORBIDDEN", "Not on this plan.");
      }
    },
  };
  return { gate, asked };
};

describe.skipIf(!PROOF_URL)(
  "a newly connected app's default permission (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.SECRET_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
      // Approvals reach the gateway through its door for the api only.
      process.env.GATEWAY_INTERNAL_URL = GATEWAY;
      process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
      ({ db } = await import("@onecli/db"));
      (await import("../edition-defaults")).ensureEditionDefaults();
      // No build hooks in a bare test process: bring an access check, so
      // "Always allow" can ask who may change an agent's permissions.
      (await import("../providers/access-check")).initAccessCheck(
        (await import("../testing/membership-access-check"))
          .membershipAccessCheck,
      );
      connections = await import("./connection-service");
      permissions = await import("./permission-service");
      await reset();
    });

    afterAll(async () => {
      await useGate(null);
      await reset();
      await db.$disconnect();
    });

    beforeEach(async () => {
      const providers = await import("../providers");
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      await db.user.create({
        data: { id: USER, email: `${USER}@x.test`, externalAuthId: USER },
      });
      await db.organization.createMany({
        data: [ORG, OTHER_ORG].map((id) => ({ id, name: id, slug: id })),
      });
      await db.workspace.create({
        data: {
          id: VAULT,
          name: VAULT,
          slug: VAULT,
          organizationId: ORG,
          accessProfile: vaultAccessProfileCreate(ORG),
        },
      });
      // An older vault that is not moved yet: no access record.
      await db.workspace.create({
        data: { id: BARE, name: BARE, slug: BARE, organizationId: ORG },
      });
    });

    it("everything allowed right after connect, with no PUT", async () => {
      const before = await generationOf();
      const created = await connections.createConnection(
        { workspaceId: VAULT },
        "attio",
        CREDS,
        { userId: USER },
      );
      expect(levelsByClass(await read(created))).toEqual(ALL_ALLOW);
      // Published, once.
      expect(await generationOf()).toBe((before ?? 0) + 1);

      const rules = await liveRules();
      const classes = [...permissions.toolClassesOf("attio")];
      // One row per tool, in catalog order, then the item's own row, last:
      // every one allowed, each tool under its own name.
      expect(rules).toHaveLength(classes.length + 1);
      expect(
        rules
          .slice(0, -1)
          .map((r) => [r.targets[0]?.appTools, permissions.levelOfRule(r)]),
      ).toEqual(classes.map(([tool]) => [[tool], "allow"]));
      expect(classes.some(([, c]) => c === "write")).toBe(true);
      const last = rules.at(-1);
      expect(last?.targets[0]?.appTools).toEqual([]);
      expect([last?.action, last?.requireApproval]).toEqual(["allow", false]);
      // On the vault's record, never on an agent, a person or a group.
      const { profileId } = await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: VAULT },
      });
      for (const rule of rules) {
        expect(rule.createdByUserId).toBe(USER);
        expect(rule.targets).toHaveLength(1);
        expect(rule.targets[0]?.appConnectionId).toBe(created.id);
        expect(rule.identities).toHaveLength(1);
        expect(rule.identities[0]?.profileId).toBe(profileId);
        expect(rule.identities[0]?.agentId).toBeNull();
        expect(rule.identities[0]?.userId).toBeNull();
        expect(rule.identities[0]?.groupId).toBeNull();
      }
    });

    it("does not ask the plan gate: the default holds nothing for approval", async () => {
      const { gate, asked } = refusingGate();
      await useGate(gate);
      const created = await connections.createConnection(
        { workspaceId: VAULT },
        "attio",
        CREDS,
      );
      expect(asked).toEqual([]);
      expect(levelsByClass(await read(created))).toEqual(ALL_ALLOW);
      // No rule that needs approval reached the table, draft or live, and
      // every tool has a row of its own.
      expect(
        await db.policyRuleV2.count({
          where: { workspaceId: VAULT, requireApproval: true },
        }),
      ).toBe(0);
      const rules = await liveRules();
      expect(rules.map((r) => r.targets[0]?.appTools)).toEqual([
        ...[...permissions.toolClassesOf("attio")].map(([t]) => [t]),
        [],
      ]);
    });

    it("a gate that fails for any reason does not stop the connect", async () => {
      // The default asks nothing of the gate, so it is never reached.
      await useGate({
        assertAllowed: async () => {
          throw new Error("plan lookup is down");
        },
      });
      const created = await connections.createConnection(
        { workspaceId: VAULT },
        "attio",
        CREDS,
      );
      expect(await db.appConnection.count({ where: { id: created.id } })).toBe(
        1,
      );
      expect(levelsByClass(await read(created))).toEqual(ALL_ALLOW);
    });

    // The hosted gate is in the private folder, which this shared file may
    // not import: `private/services/app-default-hosted-gate.pg.test.ts`
    // runs the same connect under it. This one runs in the self-host lane
    // only, the lane that boots with the gate it names.
    it.runIf(process.env[API_LANE_ENV] === "onprem")(
      "connects under the self-host gate",
      async () => {
        // The gate a self-host server boots with. The default asks nothing
        // of it, but the connect must still run under it.
        await useGate(null);
        const created = await connections.createConnection(
          { workspaceId: VAULT },
          "attio",
          CREDS,
        );
        expect((await read(created)).item).toBe("allow");
      },
    );

    it("writes the row and its default in one transaction", async () => {
      const write = permissions.appDefaultWrite("attio");
      // A default that cannot be written: its record is not this vault's.
      await expect(
        connections.createConnection({ workspaceId: VAULT }, "attio", CREDS, {
          appDefault: { organizationId: OTHER_ORG, write },
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        await db.appConnection.count({ where: { workspaceId: VAULT } }),
      ).toBe(0);
      expect(await ruleCount(VAULT)).toBe(0);
      expect(await generationOf()).toBeNull();
    });

    it("gives a vault with no access record the row alone", async () => {
      const { gate, asked } = refusingGate();
      await useGate(gate);
      expect(await permissions.appDefaultFor(BARE, "attio")).toBeNull();
      const created = await connections.createConnection(
        { workspaceId: BARE },
        "attio",
        CREDS,
      );
      expect(await db.appConnection.count({ where: { id: created.id } })).toBe(
        1,
      );
      expect(await ruleCount(BARE)).toBe(0);
      // The gate is not asked for a vault that gets no default.
      expect(asked).toEqual([]);
    });

    it("gives an organization connection the row alone", async () => {
      const created = await connections.createConnection(
        { organizationId: ORG },
        "attio",
        CREDS,
      );
      expect(
        await db.appConnection.count({
          where: { id: created.id, scope: "organization" },
        }),
      ).toBe(1);
      expect(
        await db.policyRuleV2.count({
          where: {
            OR: [
              { organizationId: ORG },
              { workspaceId: { in: [VAULT, BARE] } },
            ],
          },
        }),
      ).toBe(0);
    });

    it("gives an app with no catalog the item's level alone", async () => {
      expect(permissions.toolClassesOf("appdef-no-catalog").size).toBe(0);
      const created = await connections.createConnection(
        { workspaceId: VAULT },
        "appdef-no-catalog",
        CREDS,
      );
      const rules = await liveRules();
      expect(rules).toHaveLength(1);
      expect(rules[0]?.targets[0]?.appTools).toEqual([]);
      expect([rules[0]?.action, rules[0]?.requireApproval]).toEqual([
        "allow",
        false,
      ]);
      expect((await read(created)).item).toBe("allow");
    });

    it("is add-only: a reconnect writes nothing, and what was set stays", async () => {
      const first = await connections.createConnection(
        { workspaceId: VAULT },
        "attio",
        CREDS,
      );
      // Someone turns the app off.
      await permissions.withVaultPolicyTx(VAULT, USER, async (tx) => {
        const item = { table: "connection" as const, ...first };
        await permissions.deleteItemPermissionsInTx(tx, VAULT, item);
        await permissions.writeItemPermissionsInTx(
          tx,
          ORG,
          VAULT,
          item,
          { item: "never", tools: [] },
          USER,
        );
      });
      const generation = await generationOf();
      const rows = await ruleCount(VAULT);

      await connections.reconnectConnection({ workspaceId: VAULT }, first.id, {
        access_token: "tok-reconnected",
      });
      expect(await generationOf()).toBe(generation);
      expect(await ruleCount(VAULT)).toBe(rows);
      expect(levelsByClass(await read(first))).toEqual({
        item: "never",
        read: ["never"],
        write: ["never"],
      });

      // Another app connected after it leaves the first one as it was set.
      const second = await connections.createConnection(
        { workspaceId: VAULT },
        "linear",
        CREDS,
      );
      expect((await read(first)).item).toBe("never");
      expect((await read(second)).item).toBe("allow");
    });

    it("writes the largest catalog's default inside the transaction's limit", async () => {
      // The catalog with the most tools, found here and not named, so a
      // bigger one added later is the one this runs.
      const { getAppPermissionDefinitions } =
        await import("../apps/app-permissions");
      const largest = getAppPermissionDefinitions()
        .map((def) => def.provider)
        .filter((provider) => !provider.startsWith(P))
        .map((provider) => ({
          provider,
          tools: permissions.toolClassesOf(provider).size,
        }))
        .sort((a, b) => b.tools - a.tools)[0];
      expect(largest?.tools).toBeGreaterThan(100);
      const created = await connections.createConnection(
        { workspaceId: VAULT },
        largest?.provider ?? "",
        CREDS,
      );
      expect(await liveRules()).toHaveLength((largest?.tools ?? 0) + 1);
      expect(levelsByClass(await read(created))).toEqual(ALL_ALLOW);
      // The transaction's own limit is what this pins, so the test waits
      // longer than it: on a busy machine the write has passed the test
      // runner's five seconds.
    }, 40_000);

    it("a vault's policy transaction outlasts Prisma's five seconds", async () => {
      // A connect writes the default row by row and then publishes the
      // vault's whole draft, so its time grows with the vault. Work that
      // takes longer than the default limit still commits.
      const created = await connections.createConnection(
        { workspaceId: VAULT },
        "attio",
        CREDS,
      );
      const item = { table: "connection" as const, ...created };
      await permissions.withVaultPolicyTx(VAULT, USER, async (tx) => {
        await new Promise((resolve) => setTimeout(resolve, 5_500));
        await permissions.deleteItemPermissionsInTx(tx, VAULT, item);
        await permissions.writeItemPermissionsInTx(
          tx,
          ORG,
          VAULT,
          item,
          { item: "never", tools: [] },
          USER,
        );
      });
      expect((await read(created)).item).toBe("never");
    }, 20_000);

    it("refuses a caller's transaction that did not settle the default first", async () => {
      await expect(
        db.$transaction((tx) =>
          connections.createConnection(
            { workspaceId: VAULT },
            "attio",
            CREDS,
            {},
            tx,
          ),
        ),
      ).rejects.toThrow("appDefault");
      expect(
        await db.appConnection.count({ where: { workspaceId: VAULT } }),
      ).toBe(0);
    });

    describe("the GitHub installation connect", () => {
      const github = (scope: {
        workspaceId?: string;
        organizationId?: string;
      }) => ({
        scope,
        organizationId: ORG,
        credentials: {
          type: "github_app",
          app_id: "123",
          installation_id: "456",
          private_key:
            "-----BEGIN RSA PRIVATE KEY-----\nx\n-----END RSA PRIVATE KEY-----",
          access_token: "original",
        },
        options: {
          metadata: { installationId: "456", username: "acme" },
          userId: USER,
        },
      });

      it("writes the default with the row in a vault, and nothing on reconnect", async () => {
        const service = await import("./github-installation-connect-service");
        const first = await service.connectGitHubInstallation(
          github({ workspaceId: VAULT }),
        );
        if (first.status !== "created") throw new Error(first.status);
        const item = { id: first.connection.id, provider: "github-app" };
        expect(levelsByClass(await read(item))).toEqual(ALL_ALLOW);
        const generation = await generationOf();
        const rows = await ruleCount(VAULT);

        // The same installation again lands on the same row.
        const again = await service.connectGitHubInstallation(
          github({ workspaceId: VAULT }),
        );
        expect(again.status).toBe("reconnected");
        expect(await generationOf()).toBe(generation);
        expect(await ruleCount(VAULT)).toBe(rows);
      });

      it("does not ask the plan gate, and a refusing one changes nothing", async () => {
        const { gate, asked } = refusingGate();
        await useGate(gate);
        const service = await import("./github-installation-connect-service");
        const first = await service.connectGitHubInstallation(
          github({ workspaceId: VAULT }),
        );
        if (first.status !== "created") throw new Error(first.status);
        expect(asked).toEqual([]);
        expect(
          levelsByClass(
            await read({ id: first.connection.id, provider: "github-app" }),
          ),
        ).toEqual(ALL_ALLOW);
      });

      it("writes none for an organization connection, or a vault with no record", async () => {
        const service = await import("./github-installation-connect-service");
        const org = await service.connectGitHubInstallation(
          github({ organizationId: ORG }),
        );
        expect(org.status).toBe("created");
        await db.appConnection.deleteMany({ where: { organizationId: ORG } });
        const bare = await service.connectGitHubInstallation(
          github({ workspaceId: BARE }),
        );
        expect(bare.status).toBe("created");
        expect(
          await db.policyRuleV2.count({
            where: {
              OR: [
                { organizationId: ORG },
                { workspaceId: { in: [VAULT, BARE] } },
              ],
            },
          }),
        ).toBe(0);
      });
    });

    it("the connecting agent's grant, kept, does not rewrite the default", async () => {
      const { profileId } = await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: VAULT },
      });
      await db.agent.create({
        data: {
          id: AGENT,
          workspaceId: VAULT,
          name: AGENT,
          identifier: AGENT,
        },
      });
      await db.agentProfile.create({
        data: { agentId: AGENT, profileId, organizationId: ORG },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}")),
      );
      try {
        const created = await connections.createConnection(
          { workspaceId: VAULT },
          "appdef-no-catalog",
          CREDS,
        );
        const generation = await generationOf();
        const { grantConnectingAgent } =
          await import("./agent-connect-grant-service");
        await grantConnectingAgent(VAULT, created.id, AGENT, USER);
        // Its old answer for an app with no catalog was full access. The
        // default is already there, so it adds nothing.
        expect(await generationOf()).toBe(generation);
        expect((await read(created)).item).toBe("allow");
        expect(
          await db.policyRuleIdentity.count({ where: { agentId: AGENT } }),
        ).toBe(0);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("the connecting agent's grant leaves every tool's own row", async () => {
      // The grant's old default names no write tool. Written over the
      // default it would take those rows away, and with them the name a
      // card shows once a tool is turned to "ask". Two checks each stop
      // it: the grant is add-only, and a vault that already has
      // permissions on the item keeps them.
      const { profileId } = await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: VAULT },
      });
      await db.agent.create({
        data: {
          id: AGENT,
          workspaceId: VAULT,
          name: AGENT,
          identifier: AGENT,
        },
      });
      await db.agentProfile.create({
        data: { agentId: AGENT, profileId, organizationId: ORG },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}")),
      );
      try {
        const attio = await connections.createConnection(
          { workspaceId: VAULT },
          "attio",
          CREDS,
        );
        const before = (await liveRules()).map((r) => r.logicalId);
        const generation = await generationOf();
        const { grantConnectingAgent } =
          await import("./agent-connect-grant-service");
        await grantConnectingAgent(VAULT, attio.id, AGENT, USER);
        expect(await generationOf()).toBe(generation);
        expect((await liveRules()).map((r) => r.logicalId)).toEqual(before);
        expect(namedTools(await liveRules(), attio.id)).toEqual([
          ...permissions.toolClassesOf("attio").keys(),
        ]);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("a person's grant write replaces that app's own rows and no other item's", async () => {
      // A grant save writes that app's rows anew: the item's level, a row
      // for each allowed tool, and a row for each tool the person leaves
      // at "needs approval". Nothing of another app or of a key is
      // touched.
      const { profileId } = await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: VAULT },
      });
      await db.agent.create({
        data: {
          id: AGENT,
          workspaceId: VAULT,
          name: AGENT,
          identifier: AGENT,
        },
      });
      await db.agentProfile.create({
        data: { agentId: AGENT, profileId, organizationId: ORG },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}")),
      );
      try {
        const attio = await connections.createConnection(
          { workspaceId: VAULT },
          "attio",
          CREDS,
        );
        const linear = await connections.createConnection(
          { workspaceId: VAULT },
          "linear",
          CREDS,
        );
        const key = await db.secret.create({
          data: {
            workspaceId: VAULT,
            name: "key",
            type: "generic",
            encryptedValue: "enc:value",
            hostPattern: "api.appdef.example.test",
          },
        });
        await permissions.withVaultPolicyTx(VAULT, USER, (tx) =>
          permissions.writeItemPermissionsInTx(
            tx,
            ORG,
            VAULT,
            { table: "secret", id: key.id },
            permissions.KEY_DEFAULT,
            USER,
          ),
        );
        /** The draft rows of one item, in priority order. The place in
         * the vault's order and the time of the last write are left out:
         * a publish renumbers the whole draft. */
        const draftOf = async (where: {
          appConnectionId?: string;
          secretId?: string;
        }) =>
          (
            await db.policyRuleV2.findMany({
              where: {
                workspaceId: VAULT,
                status: "draft",
                targets: { some: where },
              },
              include: { identities: true, targets: true },
              orderBy: [{ priority: "asc" }, { id: "asc" }],
            })
          ).map((row) => ({ ...row, priority: null, updatedAt: null }));
        const draftCount = () =>
          db.policyRuleV2.count({
            where: { workspaceId: VAULT, status: "draft" },
          });
        const toolsOf = (rows: Awaited<ReturnType<typeof draftOf>>) =>
          rows.flatMap((r) => r.targets.flatMap((t) => t.appTools)).sort();

        const writes = writeToolsOf("attio");
        const reads = [...permissions.toolClassesOf("attio")]
          .filter(([, c]) => c === "read")
          .map(([t]) => t);
        const [kept, ...left] = writes;
        expect(left.length).toBeGreaterThan(1);

        const linearBefore = JSON.stringify(
          await draftOf({ appConnectionId: linear.id }),
        );
        const keyBefore = JSON.stringify(await draftOf({ secretId: key.id }));
        const attioBefore = await draftOf({ appConnectionId: attio.id });
        expect(toolsOf(attioBefore)).toEqual([...reads, ...writes].sort());
        const countBefore = await draftCount();
        const linearLive = (await liveRules())
          .filter((r) => r.targets.some((t) => t.appConnectionId === linear.id))
          .map((r) => r.logicalId);

        const grants = await import("./grants-service");
        const result = await grants.setConnectionGrant(
          { workspaceId: VAULT, organizationId: ORG },
          AGENT,
          attio.id,
          { access: "custom", allow: [...reads, kept ?? ""], ask: left },
          USER,
        );
        expect(result.changed).toBe(true);

        // The other app's rows and the key's row: the same rows, in the
        // same order among themselves, with every field but their place.
        expect(
          JSON.stringify(await draftOf({ appConnectionId: linear.id })),
        ).toBe(linearBefore);
        expect(JSON.stringify(await draftOf({ secretId: key.id }))).toBe(
          keyBefore,
        );
        expect(
          (await liveRules())
            .filter((r) =>
              r.targets.some((t) => t.appConnectionId === linear.id),
            )
            .map((r) => r.logicalId),
        ).toEqual(linearLive);

        // This app's rows: every one written anew. A row of its own for
        // each allowed tool, the item's row, and one for each tool left
        // at "needs approval".
        const attioAfter = await draftOf({ appConnectionId: attio.id });
        const oldIds = new Set(attioBefore.map((r) => r.id));
        expect(attioAfter.filter((r) => oldIds.has(r.id))).toEqual([]);
        expect(toolsOf(attioAfter)).toEqual([...reads, ...writes].sort());
        expect(attioAfter.filter((r) => r.requireApproval)).toHaveLength(
          left.length + 1,
        );
        expect(attioAfter).toHaveLength(reads.length + writes.length + 1);
        // The whole draft is the size it was.
        expect(await draftCount()).toBe(countBefore);

        // What it reads as, and the tools a card can still name.
        const levels = new Map(
          (await read(attio)).tools.map((t) => [t.tool, t.level]),
        );
        expect(levels.get(kept ?? "")).toBe("allow");
        for (const tool of left) expect(levels.get(tool)).toBe("ask");
        expect(namedAsk(await liveRules(), attio.id).sort()).toEqual(
          [...left].sort(),
        );
        expect(levelsByClass(await read(linear))).toEqual(ALL_ALLOW);
      } finally {
        vi.unstubAllGlobals();
      }
      // Three connects and a grant save, each a publish: past the test
      // runner's five seconds on a busy machine.
    }, 40_000);

    describe("Always allow on the vault's record", () => {
      const onRecord = async () => {
        const { profileId } = await db.accessProfileVault.findFirstOrThrow({
          where: { vaultId: VAULT },
        });
        await db.agent.create({
          data: {
            id: AGENT,
            workspaceId: VAULT,
            name: AGENT,
            identifier: AGENT,
          },
        });
        await db.agentProfile.create({
          data: { agentId: AGENT, profileId, organizationId: ORG },
        });
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => new Response("{}")),
        );
        return import("./grants-service");
      };
      const scope = { workspaceId: VAULT, organizationId: ORG };

      it("flips the one tool and keeps every other write tool's own row", async () => {
        const grants = await onRecord();
        try {
          const created = await connections.createConnection(
            { workspaceId: VAULT },
            "attio",
            CREDS,
          );
          await holdWrites(created);
          await grants.allowToolsOnProfile(
            scope,
            AGENT,
            created.id,
            ["update_record"],
            USER,
          );
          const rules = await liveRules();
          expect(namedAsk(rules, created.id)).toEqual(
            writeToolsOf("attio").filter((t) => t !== "update_record"),
          );
          const levels = new Map(
            (await read(created)).tools.map((t) => [t.tool, t.level]),
          );
          expect(levels.get("update_record")).toBe("allow");
          expect(levels.get("create_record")).toBe("ask");
          // A second click, on another tool, still finds its row.
          await grants.allowToolsOnProfile(
            scope,
            AGENT,
            created.id,
            ["create_record"],
            USER,
          );
          expect(namedAsk(await liveRules(), created.id)).toEqual(
            writeToolsOf("attio").filter(
              (t) => t !== "update_record" && t !== "create_record",
            ),
          );
        } finally {
          vi.unstubAllGlobals();
        }
      });

      it("the click itself commits when the vault's lock keeps it waiting past five seconds", async () => {
        // Through the real service, as a card's button calls it. Another
        // writer holds the vault's lock, so the click waits inside its own
        // transaction for longer than Prisma's default limit.
        await onRecord();
        try {
          await db.organizationMember.create({
            data: {
              organizationId: ORG,
              userId: USER,
              userEmail: `${USER}@x.test`,
              role: "owner",
            },
          });
          const created = await connections.createConnection(
            { workspaceId: VAULT },
            "attio",
            CREDS,
          );
          await holdWrites(created);
          const holder = await db.policyRuleV2.findFirstOrThrow({
            where: {
              workspaceId: VAULT,
              status: "draft",
              requireApproval: true,
              targets: { some: { appTools: { has: "update_record" } } },
            },
          });
          const decided: string[] = [];
          vi.stubGlobal(
            "fetch",
            vi.fn(async (input: unknown) => {
              const url = String(input);
              if (url.startsWith(`${GATEWAY}/internal/approvals/pending`)) {
                return new Response(
                  JSON.stringify({
                    requests: [
                      {
                        id: "ap-1",
                        method: "PATCH",
                        host: "api.attio.com:443",
                        path: "/v2/objects/people/records/4f9c2d1e-8b7a-4c3d-9e2f-1a2b3c4d5e6f",
                        app: "attio",
                        ruleId: holder.logicalId,
                        grantTool: {
                          connectionId: created.id,
                          toolId: "update_record",
                        },
                        agent: { id: AGENT },
                      },
                    ],
                  }),
                );
              }
              const m = url.match(/\/internal\/approvals\/([^/]+)\/decision/);
              if (m?.[1]) {
                decided.push(decodeURIComponent(m[1]));
                return new Response(JSON.stringify({ success: true }));
              }
              return new Response("{}");
            }),
          );
          const { alwaysAllowApprovals } =
            await import("./always-allow-service");
          const lock = await holdVaultLock(db, VAULT, 7_000);
          const result = await alwaysAllowApprovals({
            ...scope,
            userId: USER,
            userEmail: `${USER}@x.test`,
            approvalIds: ["ap-1"],
          });
          await lock.released;
          expect(result).toEqual({
            decided: ["ap-1"],
            alreadySettled: [],
            failed: [],
          });
          expect(decided).toEqual(["ap-1"]);
          const levels = new Map(
            (await read(created)).tools.map((t) => [t.tool, t.level]),
          );
          expect(levels.get("update_record")).toBe("allow");
        } finally {
          vi.unstubAllGlobals();
        }
      }, 40_000);

      it("keeps the offer on an approval-gated tool after a grant save", async () => {
        const grants = await onRecord();
        try {
          const created = await connections.createConnection(
            { workspaceId: VAULT },
            "attio",
            CREDS,
          );
          const writes = writeToolsOf("attio");
          const reads = [...permissions.toolClassesOf("attio")]
            .filter(([, c]) => c === "read")
            .map(([t]) => t);
          const [granted, clicked, ...rest] = writes;
          if (!granted || !clicked) throw new Error("attio has two writes");
          expect(rest.length).toBeGreaterThan(0);
          const save = () =>
            grants.setConnectionGrant(
              scope,
              AGENT,
              created.id,
              {
                access: "custom",
                allow: [...reads, granted],
                ask: [clicked, ...rest],
              },
              USER,
            );
          expect((await save()).changed).toBe(true);
          // The offer: a card names a tool only when a rule that holds it
          // for approval lists it.
          expect(namedAsk(await liveRules(), created.id).sort()).toEqual(
            [clicked, ...rest].sort(),
          );
          // The same save again writes nothing.
          const generation = await generationOf();
          expect((await save()).changed).toBe(false);
          expect(await generationOf()).toBe(generation);

          const rowsOf = async () =>
            (await liveRules()).flatMap((r) =>
              r.targets.flatMap((t) =>
                t.appConnectionId === created.id
                  ? t.appTools.map((tool) => ({
                      tool,
                      ask: r.requireApproval,
                      action: r.action,
                    }))
                  : [],
              ),
            );
          const before = await rowsOf();
          await grants.allowToolsOnProfile(
            scope,
            AGENT,
            created.id,
            [clicked],
            USER,
          );
          const after = await rowsOf();
          // One row changed, the clicked tool's, from ask to allow. No
          // tool gained a row and none lost one.
          const key = (r: { tool: string }) => r.tool;
          expect(after.map(key).sort()).toEqual(before.map(key).sort());
          const changed = after.filter(
            (a) => !before.some((b) => b.tool === a.tool && b.ask === a.ask),
          );
          expect(changed).toEqual([
            { tool: clicked, ask: false, action: "allow" },
          ]);
          const levels = new Map(
            (await read(created)).tools.map((t) => [t.tool, t.level]),
          );
          expect(levels.get(clicked)).toBe("allow");
          for (const tool of rest) expect(levels.get(tool)).toBe("ask");
          expect(namedAsk(await liveRules(), created.id).sort()).toEqual(
            [...rest].sort(),
          );
        } finally {
          vi.unstubAllGlobals();
        }
      }, 40_000);

      it("a grant save that reads the same writes nothing, also where a tool has no row of its own", async () => {
        // The short form: the item needs approval and no write tool has
        // a row. The same grant saved again reads the same, so nothing
        // is written and no row is added.
        const grants = await onRecord();
        try {
          const created = await connections.createConnection(
            { workspaceId: VAULT },
            "attio",
            CREDS,
          );
          const writes = writeToolsOf("attio");
          const reads = [...permissions.toolClassesOf("attio")]
            .filter(([, c]) => c === "read")
            .map(([t]) => t);
          const item = { table: "connection" as const, ...created };
          await permissions.withVaultPolicyTx(VAULT, USER, async (tx) => {
            await permissions.deleteItemPermissionsInTx(tx, VAULT, item);
            await permissions.writeItemPermissionsInTx(
              tx,
              ORG,
              VAULT,
              item,
              {
                item: "ask",
                tools: reads.map((tool) => ({ tool, level: "allow" })),
              },
              USER,
            );
          });
          expect(namedAsk(await liveRules(), created.id)).toEqual([]);
          const levelsBefore = JSON.stringify(await read(created));
          const generation = await generationOf();
          const result = await grants.setConnectionGrant(
            scope,
            AGENT,
            created.id,
            { access: "custom", allow: reads, ask: writes },
            USER,
          );
          expect(result.changed).toBe(false);
          expect(await generationOf()).toBe(generation);
          expect(JSON.stringify(await read(created))).toBe(levelsBefore);
          expect(namedAsk(await liveRules(), created.id)).toEqual([]);
        } finally {
          vi.unstubAllGlobals();
        }
      }, 40_000);

      it("adds no row for a tool that had none of its own", async () => {
        // The shape a person's PUT or an old grant leaves: the item needs
        // approval, one write tool is named, the rest only read as "ask".
        const grants = await onRecord();
        try {
          const created = await connections.createConnection(
            { workspaceId: VAULT },
            "attio",
            CREDS,
          );
          const item = { table: "connection" as const, ...created };
          await permissions.withVaultPolicyTx(VAULT, USER, async (tx) => {
            await permissions.deleteItemPermissionsInTx(tx, VAULT, item);
            await permissions.writeItemPermissionsInTx(
              tx,
              ORG,
              VAULT,
              item,
              {
                item: "ask",
                tools: [
                  { tool: "update_record", level: "ask" },
                  { tool: "delete_record", level: "ask" },
                ],
              },
              USER,
            );
          });
          await grants.allowToolsOnProfile(
            scope,
            AGENT,
            created.id,
            ["update_record"],
            USER,
          );
          expect(namedAsk(await liveRules(), created.id)).toEqual([
            "delete_record",
          ]);
        } finally {
          vi.unstubAllGlobals();
        }
      });
    });
  },
);
