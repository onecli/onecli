import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * Other reads and other writes on REAL PostgreSQL: a write that sets them
 * apart stores the method on the row for the stricter one, in the draft and
 * in the published generation the gateway loads, and reads back as written.
 *
 *   - the two levels, the method and the order of the stored rows;
 *   - a second write of the same levels stores the same rows;
 *   - set alike again, the rows are the ones from before they were two;
 *   - "Always allow" on a tool leaves both levels as they were;
 *   - the plan gate is asked for a "Needs approval" in either level;
 *   - the rules read for one service are its own, and read the same.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Connections = typeof import("./connection-service");
type Permissions = typeof import("./permission-service");
type ToolAllow = typeof import("./vault-tool-allow");
type Write = import("./permission-service").PermissionWrite;

let db: Db;
let connections: Connections;
let permissions: Permissions;
let toolAllow: ToolAllow;

const P = "otherlvl-";
const ORG = `${P}org`;
const VAULT = `${P}vault`;
const USER = `${P}user`;
const CREDS = { access_token: "tok-other-levels" };

const reset = async () => {
  await db.auditLog.deleteMany({ where: { workspaceId: VAULT } });
  await db.policyRuleV2.deleteMany({
    where: { OR: [{ workspaceId: VAULT }, { organizationId: ORG }] },
  });
  await db.appConnection.deleteMany({
    where: { OR: [{ workspaceId: VAULT }, { organizationId: ORG }] },
  });
  await db.workspace.deleteMany({ where: { id: VAULT } });
  await db.accessProfile.deleteMany({ where: { organizationId: ORG } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
};

type Connection = { id: string; provider: string };

/** The rows for every request outside the tools, as [name, level, method]. */
const otherRows = async (status: "draft" | "published") => {
  const max = await db.policyRuleV2.aggregate({
    where: { workspaceId: VAULT, status },
    _max: { generation: true },
  });
  const rules = await db.policyRuleV2.findMany({
    where: {
      workspaceId: VAULT,
      status,
      generation: max._max.generation ?? -1,
      source: "permission",
    },
    include: { targets: true },
    orderBy: [{ priority: "asc" }, { id: "asc" }],
  });
  return rules
    .filter((r) => r.targets[0]?.appTools.length === 0)
    .map((r) => [
      r.name,
      permissions.levelOfRule(r),
      r.targets[0]?.method ?? null,
    ]);
};

const toolRowCount = async () =>
  db.policyRuleV2.count({
    where: {
      workspaceId: VAULT,
      status: "draft",
      source: "permission",
      targets: { some: { appTools: { isEmpty: false } } },
    },
  });

const put = async (connection: Connection, write: Write) => {
  const service = { table: "connection" as const, ...connection };
  permissions.assertPermissionWrite(service, write);
  await permissions.assertLevelsAllowed(ORG, VAULT, service, write);
  await permissions.withVaultPolicyTx(VAULT, USER, async (tx) => {
    await permissions.deleteServicePermissionsInTx(tx, VAULT, service);
    await permissions.writeServicePermissionsInTx(
      tx,
      ORG,
      VAULT,
      service,
      write,
      USER,
    );
  });
};

/** What the service reads as, through the reader the gateway mirrors. */
const read = async (connection: Connection) =>
  permissions.servicePermissionsFrom(
    { table: "connection", ...connection },
    await permissions.loadVaultPermissionRules(ORG, VAULT),
  );

const levels = (p: Awaited<ReturnType<typeof read>>) => [
  p.service,
  p.otherReads,
  p.otherWrites,
];

describe.skipIf(!PROOF_URL)(
  "other reads and other writes (real PostgreSQL)",
  () => {
    let attio: Connection;

    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.SECRET_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
      ({ db } = await import("@onecli/db"));
      (await import("../edition-defaults")).ensureEditionDefaults();
      connections = await import("./connection-service");
      permissions = await import("./permission-service");
      toolAllow = await import("./vault-tool-allow");
      await reset();
    });

    afterAll(async () => {
      (await import("../providers")).initRuleActionGate(null);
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
      await db.organization.create({
        data: { id: ORG, name: ORG, slug: ORG },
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
      attio = await connections.createConnection(
        { workspaceId: VAULT },
        "attio",
        CREDS,
        { userId: USER },
      );
    });

    it("a new app has one row and no method: both levels allowed", async () => {
      expect(levels(await read(attio))).toEqual(["allow", "allow", "allow"]);
      expect(await otherRows("published")).toEqual([
        ["Permission", "allow", null],
      ]);
    });

    it("reads stricter: stored first with GET,HEAD, published, read back", async () => {
      const tools = permissions.toolClassesOf("attio").size;
      await put(attio, { service: "allow", otherReads: "ask", tools: [] });
      const rows = [
        ["Permission other reads", "ask", "GET,HEAD"],
        ["Permission other writes", "allow", null],
      ];
      expect(await otherRows("draft")).toEqual(rows);
      // The generation the gateway loads carries the method too.
      expect(await otherRows("published")).toEqual(rows);
      // Every tool by name, so none falls to a row narrowed by method.
      expect(await toolRowCount()).toBe(tools);
      const back = await read(attio);
      expect(levels(back)).toEqual(["ask", "ask", "allow"]);
      expect(back.otherSplit).toBe(true);
      expect(back.tools.every((t) => t.level === "allow")).toBe(true);

      // The same write again stores the same rows.
      await put(attio, { service: "allow", otherReads: "ask", tools: [] });
      expect(await otherRows("published")).toEqual(rows);
      expect(await toolRowCount()).toBe(tools);
    });

    it("writes stricter: stored first with !GET,HEAD", async () => {
      await put(attio, { service: "allow", otherWrites: "never", tools: [] });
      expect(await otherRows("published")).toEqual([
        ["Permission other writes", "never", "!GET,HEAD"],
        ["Permission other reads", "allow", null],
      ]);
      expect(levels(await read(attio))).toEqual(["never", "allow", "never"]);
    });

    it("set alike again: the one row from before they were two", async () => {
      await put(attio, { service: "allow", otherReads: "ask", tools: [] });
      await put(attio, { service: "ask", tools: [] });
      expect(await otherRows("published")).toEqual([
        ["Permission", "ask", null],
      ]);
      expect(await toolRowCount()).toBe(0);
      expect(levels(await read(attio))).toEqual(["ask", "ask", "ask"]);
    });

    it("Always allow on a tool leaves both levels as they were", async () => {
      const [first] = [...permissions.toolClassesOf("attio").keys()];
      if (first === undefined) throw new Error("attio lists no tool");
      await put(attio, {
        service: "allow",
        otherReads: "ask",
        tools: [{ tool: first, level: "ask" }],
      });
      const before = await otherRows("published");
      const result = await toolAllow.allowToolsOnVault(
        { organizationId: ORG, workspaceId: VAULT },
        attio.id,
        [first],
        USER,
      );
      expect(result).toEqual({ changed: true });
      const back = await read(attio);
      expect(levels(back)).toEqual(["ask", "ask", "allow"]);
      expect(back.tools.find((t) => t.tool === first)?.level).toBe("allow");
      expect(await otherRows("published")).toEqual(before);
      // A second click has nothing to change.
      expect(
        await toolAllow.allowToolsOnVault(
          { organizationId: ORG, workspaceId: VAULT },
          attio.id,
          [first],
          USER,
        ),
      ).toEqual({ changed: false });
    });

    it("reads one service's rules without the rest of the vault's", async () => {
      const other = await connections.createConnection(
        { workspaceId: VAULT },
        "attio",
        CREDS,
        { userId: USER, label: "Second" },
      );
      await put(attio, { service: "allow", otherReads: "ask", tools: [] });
      const service = { table: "connection" as const, ...attio };
      const all = await permissions.loadVaultPermissionRules(ORG, VAULT);
      const own = await permissions.loadVaultPermissionRules(
        ORG,
        VAULT,
        db,
        service,
      );
      const named = (rules: typeof all) =>
        new Set(rules.flatMap((r) => r.targets.map((t) => t.appConnectionId)));
      expect(named(all)).toEqual(new Set([attio.id, other.id]));
      expect(named(own)).toEqual(new Set([attio.id]));
      expect(permissions.servicePermissionsFrom(service, own)).toEqual(
        permissions.servicePermissionsFrom(service, all),
      );
    });

    it("asks the plan gate for a Needs approval in either level", async () => {
      const asked: string[][] = [];
      (await import("../providers")).initRuleActionGate({
        assertAllowed: async (_scope, actions) => {
          asked.push(actions);
        },
      });
      await put(attio, { service: "allow", otherWrites: "never", tools: [] });
      expect(asked).toEqual([]);
      await put(attio, { service: "allow", otherReads: "ask", tools: [] });
      expect(asked).toHaveLength(1);
      await put(attio, { service: "never", otherWrites: "ask", tools: [] });
      expect(asked).toHaveLength(2);
      // The same again, and with one level less strict: nothing new asks.
      await put(attio, { service: "never", otherWrites: "ask", tools: [] });
      await put(attio, { service: "allow", otherWrites: "ask", tools: [] });
      expect(asked).toHaveLength(2);
    });
  },
);
