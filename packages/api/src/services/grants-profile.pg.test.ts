import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { proofDatabaseUrl } from "../testing/pg-proof.js";

/**
 * The `/v1` grant writers on an agent that has a profile row, on REAL
 * PostgreSQL. Such an agent's access is its vault's
 * permissions, so every writer lands there and never on a grant row:
 *
 *   - the guard: no writer leaves a `policy_rule_identities` row naming the
 *     profile agent, checked before and after each write, and across the
 *     whole table;
 *   - a second agent on the same profile reads the same grants;
 *   - what has no permission form is refused (resources, two catch-alls);
 *   - the default attach is add-only and takes the stricter catch-all;
 *   - Always allow on a profile agent moves the tool on the profile;
 *   - a plan that refuses approvals refuses an ask write, writing nothing;
 *   - an agent with no profile row has no access: every write for it is
 *     refused (409) and writes nothing.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Grants = typeof import("./grants-service");

let db: Db;
let grants: Grants;

const P = "s6prof-";
const ORG = `${P}org`;
const VAULT = `${P}vault`;
const USER = `${P}user`;
const A = `${P}agent-a`;
const B = `${P}agent-b`;
const LEGACY = `${P}agent-legacy`;
const CONN = `${P}conn`;
const SECRET = `${P}secret`;
// Org-shared: in no vault until the move.
const ORG_CONN = `${P}org-conn`;
const ORG_SECRET = `${P}org-secret`;
// The gateway's door for the api: an address and a secret of 32 characters
// or more. Built here so no key-shaped literal sits in the file.
const GATEWAY = "http://gateway.s6prof.test";
const DOOR_SECRET = `${P}door-secret-`.repeat(3);

const scope = { workspaceId: VAULT, organizationId: ORG };

const identityRowsOf = (agentId: string) =>
  db.policyRuleIdentity.count({ where: { agentId } });

/** Whole table: no identity row names any agent that has a profile row. */
const profileAgentRows = async () => {
  const onProfile = (await db.agentProfile.findMany()).map((r) => r.agentId);
  return db.policyRuleIdentity.count({
    where: { agentId: { in: onProfile } },
  });
};

/** Runs a writer on a profile agent with the guard around it. */
const guarded = async <T>(write: () => Promise<T>): Promise<T> => {
  expect(await identityRowsOf(A)).toBe(0);
  expect(await identityRowsOf(B)).toBe(0);
  const out = await write();
  expect(await identityRowsOf(A)).toBe(0);
  expect(await identityRowsOf(B)).toBe(0);
  expect(await profileAgentRows()).toBe(0);
  return out;
};

const permissionRows = () =>
  db.policyRuleV2.count({
    where: { workspaceId: VAULT, status: "draft", source: "permission" },
  });

const reset = async () => {
  await db.auditLog.deleteMany({ where: { workspaceId: VAULT } });
  await db.policyRuleV2.deleteMany({ where: { workspaceId: VAULT } });
  await db.agentProfile.deleteMany({ where: { organizationId: ORG } });
  await db.agent.deleteMany({ where: { workspaceId: VAULT } });
  await db.policyRuleV2.deleteMany({ where: { organizationId: ORG } });
  await db.appConnection.deleteMany({
    where: { OR: [{ workspaceId: VAULT }, { organizationId: ORG }] },
  });
  await db.secret.deleteMany({
    where: { OR: [{ workspaceId: VAULT }, { organizationId: ORG }] },
  });
  await db.workspace.deleteMany({ where: { id: VAULT } });
  await db.accessProfile.deleteMany({ where: { organizationId: ORG } });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.user.deleteMany({ where: { id: USER } });
};

let fetchSpy: { mockRestore: () => void };
let pending: unknown[] = [];
const decided: string[] = [];

describe.skipIf(!PROOF_URL)(
  "grant writers on a profile agent (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      // Approvals reach the gateway through its door for the api only.
      process.env.GATEWAY_INTERNAL_URL = GATEWAY;
      process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
      ({ db } = await import("@onecli/db"));
      (await import("../edition-defaults")).ensureEditionDefaults();
      // No build hooks in a bare test process: bring an access check.
      (await import("../providers/access-check")).initAccessCheck(
        (await import("../testing/membership-access-check"))
          .membershipAccessCheck,
      );
      grants = await import("./grants-service");
      fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (input) => {
          const url = String(input);
          if (url.startsWith(`${GATEWAY}/internal/approvals/pending`)) {
            return new Response(JSON.stringify({ requests: pending }));
          }
          const m = url.match(/\/internal\/approvals\/([^/]+)\/decision/);
          if (m) {
            decided.push(decodeURIComponent(m[1]!));
            return new Response(JSON.stringify({ success: true }));
          }
          return new Response("{}");
        });
      await reset();
    });

    afterAll(async () => {
      await reset();
      fetchSpy.mockRestore();
      await db.$disconnect();
    });

    beforeEach(async () => {
      const providers = await import("../providers");
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      pending = [];
      decided.length = 0;
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      await db.user.create({
        data: { id: USER, email: `${USER}@x.test`, externalAuthId: USER },
      });
      await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
      await db.organizationMember.create({
        data: {
          organizationId: ORG,
          userId: USER,
          userEmail: `${USER}@x.test`,
          role: "owner",
        },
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
      const { profileId } = await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: VAULT },
      });
      for (const id of [A, B, LEGACY]) {
        await db.agent.create({
          data: {
            id,
            workspaceId: VAULT,
            name: id,
            identifier: id,
          },
        });
      }
      // Seeded directly: the move that writes these is a later slice.
      for (const agentId of [A, B]) {
        await db.agentProfile.create({
          data: { agentId, profileId, organizationId: ORG },
        });
      }
      await db.appConnection.create({
        data: {
          id: CONN,
          workspaceId: VAULT,
          provider: "attio",
          label: "attio",
          scope: "workspace",
          status: "connected",
        },
      });
      await db.secret.create({
        data: {
          id: SECRET,
          workspaceId: VAULT,
          name: "k",
          type: "generic",
          encryptedValue: "x",
          hostPattern: "api.example.com",
        },
      });
      await db.appConnection.create({
        data: {
          id: ORG_CONN,
          workspaceId: null,
          organizationId: ORG,
          provider: "attio",
          label: "org attio",
          scope: "organization",
          status: "connected",
        },
      });
      await db.secret.create({
        data: {
          id: ORG_SECRET,
          workspaceId: null,
          organizationId: ORG,
          scope: "organization",
          name: "org-k",
          type: "generic",
          encryptedValue: "x",
          hostPattern: "api.example.com",
        },
      });
    });

    const allRuleRows = () =>
      db.policyRuleV2.count({
        where: { OR: [{ workspaceId: VAULT }, { organizationId: ORG }] },
      });

    it("an org-shared credential is not in the vault: every profile writer answers 404 and writes nothing", async () => {
      const writes: [string, () => Promise<unknown>][] = [
        [
          "set connection",
          () =>
            grants.setConnectionGrant(
              scope,
              A,
              ORG_CONN,
              { access: "full" },
              USER,
            ),
        ],
        [
          "remove connection",
          () => grants.removeConnectionGrant(scope, A, ORG_CONN, USER),
        ],
        ["set secret", () => grants.setSecretGrant(scope, A, ORG_SECRET, USER)],
        [
          "remove secret",
          () => grants.removeSecretGrant(scope, A, ORG_SECRET, USER),
        ],
        [
          "default attach",
          () => grants.attachDefaultConnectionGrant(scope, A, ORG_CONN, USER),
        ],
        [
          "always allow",
          () =>
            grants.allowToolsOnProfile(
              scope,
              A,
              ORG_CONN,
              ["update_record"],
              USER,
            ),
        ],
      ];
      for (const [name, write] of writes) {
        await expect(guarded(write), name).rejects.toMatchObject({
          code: "NOT_FOUND",
          message: "Not in this agent's vault.",
        });
      }
      expect(await allRuleRows()).toBe(0);
    });

    it("the profile read lists no org-shared item", async () => {
      // A planted vault permission on them (a bad write from before
      // this fence): the read must still not list them.
      const perm = await import("./permission-service");
      const policy = await import("./policy-service");
      const scopeBase = { scope: "workspace" as const, workspaceId: VAULT };
      await db.$transaction(async (tx) => {
        await policy.lockScope(tx, scopeBase);
        for (const item of [
          { table: "connection" as const, id: ORG_CONN, provider: "attio" },
          { table: "secret" as const, id: ORG_SECRET },
        ]) {
          await perm.writeItemPermissionsInTx(
            tx,
            ORG,
            VAULT,
            item,
            { item: "allow", tools: [] },
            USER,
          );
        }
        await policy.publishDraftInTx(tx, scopeBase, USER);
      });
      await grants.setConnectionGrant(scope, A, CONN, { access: "full" }, USER);
      const read = await grants.getAgentGrants(scope, B);
      expect(read.connections.map((c) => c.connectionId)).toEqual([CONN]);
      expect(read.secrets).toEqual([]);
      const byConn = await grants.getConnectionGrants(scope, ORG_CONN);
      expect(byConn.agents).toEqual([]);
      const access = await grants.getSecretAgentAccess(scope, ORG_SECRET);
      expect(access.agents.filter((x) => x.granted)).toEqual([]);
    });

    it("an agent with no profile row is refused (409) and writes nothing", async () => {
      const before = await db.policyRuleV2.count({
        where: { workspaceId: VAULT },
      });
      for (const write of [
        () =>
          grants.setConnectionGrant(
            scope,
            LEGACY,
            ORG_CONN,
            { access: "full" },
            USER,
          ),
        () =>
          grants.setConnectionGrant(
            scope,
            LEGACY,
            CONN,
            { access: "full" },
            USER,
          ),
        () => grants.setSecretGrant(scope, LEGACY, ORG_SECRET, USER),
        () => grants.removeConnectionGrant(scope, LEGACY, CONN, USER),
      ]) {
        await expect(write()).rejects.toMatchObject({ code: "CONFLICT" });
      }
      expect(await identityRowsOf(LEGACY)).toBe(0);
      expect(
        await db.policyRuleV2.count({ where: { workspaceId: VAULT } }),
      ).toBe(before);
      const read = await grants.getAgentGrants(scope, LEGACY);
      expect(read.connections).toEqual([]);
      expect(read.secrets).toEqual([]);
    });

    it("a connection grant lands on the profile, and agent B reads the same", async () => {
      const res = await guarded(() =>
        grants.setConnectionGrant(scope, A, CONN, { access: "full" }, USER),
      );
      expect(res.changed).toBe(true);
      expect(res.ruleIds).toEqual([]);
      expect(await permissionRows()).toBeGreaterThan(0);
      const a = (await grants.getAgentGrants(scope, A)).connections;
      const b = (await grants.getAgentGrants(scope, B)).connections;
      expect(a).toEqual(b);
      expect(a[0]).toMatchObject({ connectionId: CONN, access: "full" });
      // A second identical write is the no-op.
      const again = await guarded(() =>
        grants.setConnectionGrant(scope, B, CONN, { access: "full" }, USER),
      );
      expect(again.changed).toBe(false);
      const byConn = await grants.getConnectionGrants(scope, CONN);
      expect(byConn.agents.map((g) => g.agentId).sort()).toEqual([A, B]);
    });

    it("custom keeps its tools, and detach clears the item", async () => {
      await guarded(() =>
        grants.setConnectionGrant(
          scope,
          A,
          CONN,
          {
            access: "custom",
            allow: ["list_records"],
            ask: ["update_record"],
            otherReads: "ask",
            otherWrites: "ask",
          },
          USER,
        ),
      );
      const [g] = (await grants.getAgentGrants(scope, B)).connections;
      expect(g).toMatchObject({
        access: "custom",
        allow: ["list_records"],
        ask: ["update_record"],
        otherReads: "ask",
        otherWrites: "ask",
      });
      await guarded(() => grants.removeConnectionGrant(scope, B, CONN, USER));
      expect((await grants.getAgentGrants(scope, A)).connections).toEqual([]);
    });

    it("a secret grant and its removal land on the profile", async () => {
      await guarded(() => grants.setSecretGrant(scope, A, SECRET, USER));
      expect(
        (await grants.getAgentGrants(scope, B)).secrets.map((s) => s.secretId),
      ).toEqual([SECRET]);
      const access = await grants.getSecretAgentAccess(scope, SECRET);
      expect(
        access.agents
          .filter((x) => x.granted)
          .map((x) => x.agentId)
          .sort(),
      ).toEqual([A, B]);
      await guarded(() => grants.removeSecretGrant(scope, A, SECRET, USER));
      expect((await grants.getAgentGrants(scope, B)).secrets).toEqual([]);
    });

    it("refuses what has no permission form, writing nothing", async () => {
      await expect(
        guarded(() =>
          grants.setConnectionGrant(
            scope,
            A,
            CONN,
            {
              access: "full",
              resources: { mode: "allowlist", values: ["x"] },
            } as never,
            USER,
          ),
        ),
      ).rejects.toMatchObject({ code: "UNPROCESSABLE" });
      await expect(
        guarded(() =>
          grants.setConnectionGrant(
            scope,
            A,
            CONN,
            {
              access: "custom",
              allow: [],
              ask: [],
              otherReads: "allow",
              otherWrites: "ask",
            },
            USER,
          ),
        ),
      ).rejects.toMatchObject({ code: "UNPROCESSABLE" });
      expect(await permissionRows()).toBe(0);
      // Clearing resources is fine: there is nothing to keep.
      const ok = await guarded(() =>
        grants.setConnectionGrant(
          scope,
          A,
          CONN,
          { access: "full", resources: null },
          USER,
        ),
      );
      expect(ok.changed).toBe(true);
    });

    it("the default attach is add-only and takes the stricter catch-all", async () => {
      const first = await guarded(() =>
        grants.attachDefaultConnectionGrant(scope, A, CONN, USER),
      );
      expect(first.changed).toBe(true);
      const [g] = (await grants.getAgentGrants(scope, A)).connections;
      expect(g?.otherReads).toBe(g?.otherWrites);
      await grants.setConnectionGrant(scope, A, CONN, { access: "full" }, USER);
      const second = await guarded(() =>
        grants.attachDefaultConnectionGrant(scope, B, CONN, USER),
      );
      expect(second.changed).toBe(false);
      expect(
        (await grants.getAgentGrants(scope, B)).connections[0]?.access,
      ).toBe("full");
    });

    it("a plan that refuses approvals refuses an ask write, writing nothing", async () => {
      const providers = await import("../providers");
      const { ServiceError } = await import("./errors");
      providers.initRuleActionGate({
        assertAllowed: async (_s, actions) => {
          if (actions.includes("manual_approval")) {
            throw new ServiceError("FORBIDDEN", "Not on this plan.");
          }
        },
      });
      await expect(
        guarded(() =>
          grants.setConnectionGrant(
            scope,
            A,
            CONN,
            {
              access: "custom",
              allow: [],
              ask: ["update_record"],
              otherReads: "never",
              otherWrites: "never",
            },
            USER,
          ),
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await permissionRows()).toBe(0);
      // Allow-only needs no approval and still goes through.
      await guarded(() =>
        grants.setConnectionGrant(scope, A, CONN, { access: "full" }, USER),
      );
    });

    it("Always allow on a profile agent moves the tool on the profile", async () => {
      await grants.setConnectionGrant(
        scope,
        A,
        CONN,
        {
          access: "custom",
          allow: [],
          ask: ["update_record"],
          otherReads: "never",
          otherWrites: "never",
        },
        USER,
      );
      const holder = await db.policyRuleV2.findFirstOrThrow({
        where: {
          workspaceId: VAULT,
          status: "draft",
          source: "permission",
          requireApproval: true,
          targets: { some: { appTools: { has: "update_record" } } },
        },
      });
      pending = [
        {
          id: "ap-1",
          method: "PATCH",
          host: "api.attio.com:443",
          path: "/v2/objects/people/records/4f9c2d1e-8b7a-4c3d-9e2f-1a2b3c4d5e6f",
          app: "attio",
          ruleId: holder.logicalId,
          grantTool: { connectionId: CONN, toolId: "update_record" },
          agent: { id: A },
        },
      ];
      const svc = await import("./always-allow-service");
      const out = await guarded(() =>
        svc.alwaysAllowApprovals({
          ...scope,
          userId: USER,
          userEmail: `${USER}@x.test`,
          approvalIds: ["ap-1"],
        }),
      );
      expect(out.decided).toEqual(["ap-1"]);
      const [g] = (await grants.getAgentGrants(scope, B)).connections;
      expect(g).toMatchObject({ allow: ["update_record"], ask: [] });
    });
  },
);
