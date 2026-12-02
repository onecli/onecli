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

import { proofDatabaseUrl } from "../testing/pg-proof.js";
import type {
  ItemLinkHooks,
  LinkedItemsAsk,
} from "../providers/hooks/item-link-hooks";

/**
 * "Is this item shared with this vault?" in the permission write path, on
 * REAL PostgreSQL.
 *
 * The shared code asks a hook and never reads `item_vault_links`. So:
 *
 *   - with no hook installed nothing changed: an organization item is in
 *     no vault, and a link row planted by SQL gives nothing;
 *   - with a hook that answers yes for one vault, that vault's agents get
 *     the item, and a second vault of the organization and another
 *     organization's vault do not;
 *   - the hook is asked with the organization, the vault, the table and
 *     the one id, and never for the vault's own item;
 *   - it is asked again inside the write's transaction, so an item taken
 *     away between the check and the write is refused;
 *   - the `/v1` reads and the `/v2` item routes do not show a shared item;
 *   - the writer of an item's default rules, which the routes that share
 *     an item call.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
type Grants = typeof import("./grants-service");

let db: Db;
let grants: Grants;
let hooks: typeof import("../providers/hooks/item-link-hooks");

const P = "svhook-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const ORGS = [ORG, OTHER_ORG];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
const VAULTS = [VAULT, VAULT_2, OTHER_VAULT];
const USER = `${P}user`;
/** One agent on each vault's profile. */
const A = `${P}agent`;
const A_2 = `${P}agent-2`;
const A_OTHER = `${P}agent-other`;
/** The vault's own app. */
const OWN_CONN = `${P}own-conn`;
/** The organization's items: in no vault. */
const ORG_CONN = `${P}org-conn`;
const ORG_SECRET = `${P}org-secret`;

const scope = { workspaceId: VAULT, organizationId: ORG };
const scope2 = { workspaceId: VAULT_2, organizationId: ORG };
const scopeOther = { workspaceId: OTHER_VAULT, organizationId: OTHER_ORG };

const NOT_IN_VAULT = {
  code: "NOT_FOUND",
  message: "Not in this agent's vault.",
};

/** Every question the hook was asked, with the client it was asked on. */
const asked: { client: unknown; ask: LinkedItemsAsk }[] = [];
const keyOf = (ask: LinkedItemsAsk, id: string) =>
  [ask.organizationId, ask.vaultId, ask.table, id].join("|");

/** A hook that says yes for exactly these (organization, vault, item). */
const hookFor = (
  shared: { vault: string; table: "secret" | "connection"; id: string }[],
): Pick<ItemLinkHooks, "linkedItemIds"> => {
  const yes = new Set(
    shared.map((s) =>
      keyOf({ organizationId: ORG, vaultId: s.vault, table: s.table }, s.id),
    ),
  );
  return {
    linkedItemIds: async (client, ask) => {
      asked.push({ client, ask });
      return (ask.ids ?? []).filter((id) => yes.has(keyOf(ask, id)));
    },
  };
};

const permissionRowsOn = (vaultId: string) =>
  db.policyRuleV2.count({
    where: { workspaceId: vaultId, status: "draft", source: "permission" },
  });

const allRuleRows = () =>
  db.policyRuleV2.count({
    where: {
      OR: [{ workspaceId: { in: VAULTS } }, { organizationId: { in: ORGS } }],
    },
  });

const reset = async () => {
  await db.auditLog.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.policyRuleV2.deleteMany({
    where: { workspaceId: { in: VAULTS } },
  });
  await db.policyRuleV2.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.agentProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.agent.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.itemVaultLink.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organizationMember.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: USER } });
};

/** The six writers a profile agent's `/v1` grants go through. */
const writersOn = (
  s: typeof scope,
  agent: string,
): [string, () => Promise<unknown>][] => [
  [
    "set connection",
    () =>
      grants.setConnectionGrant(s, agent, ORG_CONN, { access: "full" }, USER),
  ],
  [
    "remove connection",
    () => grants.removeConnectionGrant(s, agent, ORG_CONN, USER),
  ],
  ["set secret", () => grants.setSecretGrant(s, agent, ORG_SECRET, USER)],
  ["remove secret", () => grants.removeSecretGrant(s, agent, ORG_SECRET, USER)],
  [
    "default attach",
    () => grants.attachDefaultConnectionGrant(s, agent, ORG_CONN, USER),
  ],
  [
    "always allow",
    () =>
      grants.allowToolsOnProfile(s, agent, ORG_CONN, ["update_record"], USER),
  ],
];

let fetchSpy: { mockRestore: () => void };

describe.skipIf(!PROOF_URL)(
  "an organization item on the permission write path (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      // Read once, when the product's modules are first imported, which is
      // here. The second suite below connects an app, and a connect seals
      // the app's credentials.
      process.env.SECRET_ENCRYPTION_KEY ||= randomBytes(32).toString("base64");
      ({ db } = await import("@onecli/db"));
      (await import("../edition-defaults")).ensureEditionDefaults();
      grants = await import("./grants-service");
      hooks = await import("../providers/hooks/item-link-hooks");
      fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => new Response("{}"));
      await reset();
    });

    afterAll(async () => {
      hooks.initItemLinkHooks(null);
      await reset();
      fetchSpy.mockRestore();
      await db.$disconnect();
    });

    beforeEach(async () => {
      const providers = await import("../providers");
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      hooks.initItemLinkHooks(null);
      asked.length = 0;
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      await db.user.create({
        data: { id: USER, email: `${USER}@x.test`, externalAuthId: USER },
      });
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      const vaults: [string, string, string][] = [
        [VAULT, ORG, A],
        [VAULT_2, ORG, A_2],
        [OTHER_VAULT, OTHER_ORG, A_OTHER],
      ];
      for (const [vaultId, organizationId, agentId] of vaults) {
        await db.workspace.create({
          data: {
            id: vaultId,
            name: vaultId,
            slug: vaultId,
            organizationId,
            accessProfile: vaultAccessProfileCreate(organizationId),
          },
        });
        const { profileId } = await db.accessProfileVault.findFirstOrThrow({
          where: { vaultId },
        });
        await db.agent.create({
          data: {
            id: agentId,
            workspaceId: vaultId,
            name: agentId,
            identifier: agentId,
          },
        });
        await db.agentProfile.create({
          data: { agentId, profileId, organizationId },
        });
      }
      await db.appConnection.create({
        data: {
          id: OWN_CONN,
          workspaceId: VAULT,
          provider: "attio",
          label: "attio",
          scope: "workspace",
          status: "connected",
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

    it("with no hook, a link row alone gives nothing: every writer answers 404", async () => {
      // Rows a build with the reader would act on: one for the vault, and
      // one for all vaults.
      await db.itemVaultLink.create({
        data: {
          organizationId: ORG,
          appConnectionId: ORG_CONN,
          vaultId: VAULT,
        },
      });
      await db.itemVaultLink.create({
        data: { organizationId: ORG, secretId: ORG_SECRET, vaultId: null },
      });
      for (const [name, write] of writersOn(scope, A)) {
        await expect(write(), name).rejects.toMatchObject(NOT_IN_VAULT);
      }
      expect(await allRuleRows()).toBe(0);
    });

    it("a hook that says yes for one vault opens the item to that vault only", async () => {
      hooks.initItemLinkHooks(
        hookFor([
          { vault: VAULT, table: "connection", id: ORG_CONN },
          { vault: VAULT, table: "secret", id: ORG_SECRET },
        ]),
      );
      const conn = await grants.setConnectionGrant(
        scope,
        A,
        ORG_CONN,
        { access: "full" },
        USER,
      );
      expect(conn.changed).toBe(true);
      const sec = await grants.setSecretGrant(scope, A, ORG_SECRET, USER);
      expect(sec.changed).toBe(true);
      expect(await permissionRowsOn(VAULT)).toBe(2);
      expect(
        await db.policyRuleV2.count({
          where: {
            workspaceId: VAULT,
            source: "permission",
            targets: { some: { appConnectionId: ORG_CONN } },
          },
        }),
      ).toBeGreaterThan(0);

      // A second vault of the same organization: every writer is refused.
      for (const [name, write] of writersOn(scope2, A_2)) {
        await expect(write(), name).rejects.toMatchObject(NOT_IN_VAULT);
      }
      expect(await permissionRowsOn(VAULT_2)).toBe(0);

      // Another organization's vault: the item is outside its pool, so the
      // hook is not even asked.
      const before = asked.length;
      await expect(
        grants.setConnectionGrant(
          scopeOther,
          A_OTHER,
          ORG_CONN,
          { access: "full" },
          USER,
        ),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        grants.setSecretGrant(scopeOther, A_OTHER, ORG_SECRET, USER),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(asked.length).toBe(before);
      expect(await permissionRowsOn(OTHER_VAULT)).toBe(0);
    });

    it("the hook is asked with the organization, the vault, the table and the one id", async () => {
      hooks.initItemLinkHooks(
        hookFor([{ vault: VAULT, table: "secret", id: ORG_SECRET }]),
      );
      await grants.setSecretGrant(scope, A, ORG_SECRET, USER);
      expect(asked.length).toBeGreaterThan(0);
      for (const { ask } of asked) {
        expect(ask).toEqual({
          organizationId: ORG,
          vaultId: VAULT,
          table: "secret",
          ids: [ORG_SECRET],
        });
      }
      asked.length = 0;
      await expect(
        grants.setSecretGrant(scope2, A_2, ORG_SECRET, USER),
      ).rejects.toMatchObject(NOT_IN_VAULT);
      expect(asked.map((a) => a.ask.vaultId)).toEqual([VAULT_2]);
    });

    it("the vault's own item never asks the hook", async () => {
      hooks.initItemLinkHooks(hookFor([]));
      const own = await grants.setConnectionGrant(
        scope,
        A,
        OWN_CONN,
        { access: "full" },
        USER,
      );
      expect(own.changed).toBe(true);
      expect(asked).toEqual([]);
    });

    it("asked again inside the write's transaction: an item taken away in between is refused", async () => {
      // Yes to the caller's check, no once the write holds the lock.
      hooks.initItemLinkHooks({
        linkedItemIds: async (client, ask) => {
          asked.push({ client, ask });
          return asked.length === 1 ? [...(ask.ids ?? [])] : [];
        },
      });
      await expect(
        grants.setSecretGrant(scope, A, ORG_SECRET, USER),
      ).rejects.toMatchObject(NOT_IN_VAULT);
      expect(await allRuleRows()).toBe(0);
      expect(asked).toHaveLength(2);
      // The first on the plain client, the second on the transaction.
      expect(asked[0]?.client).toBe(db);
      expect(asked[1]?.client).not.toBe(db);
    });

    it("the /v1 reads of a profile agent do not show a shared item", async () => {
      hooks.initItemLinkHooks(
        hookFor([
          { vault: VAULT, table: "connection", id: ORG_CONN },
          { vault: VAULT, table: "secret", id: ORG_SECRET },
        ]),
      );
      await grants.setConnectionGrant(
        scope,
        A,
        OWN_CONN,
        { access: "full" },
        USER,
      );
      const written = await grants.setConnectionGrant(
        scope,
        A,
        ORG_CONN,
        { access: "full" },
        USER,
      );
      await grants.setSecretGrant(scope, A, ORG_SECRET, USER);
      // The write landed, and the answer of the write lists the vault's own
      // items only.
      expect(written.changed).toBe(true);
      expect(written.grants.connections.map((c) => c.connectionId)).toEqual([
        OWN_CONN,
      ]);
      const read = await grants.getAgentGrants(scope, A);
      expect(read.connections.map((c) => c.connectionId)).toEqual([OWN_CONN]);
      expect(read.secrets).toEqual([]);
    });

    it("the /v2 item routes do not find a shared item, whatever the hook says", async () => {
      hooks.initItemLinkHooks(
        hookFor([
          { vault: VAULT, table: "connection", id: ORG_CONN },
          { vault: VAULT, table: "secret", id: ORG_SECRET },
        ]),
      );
      const items = await import("./item-service");
      const caller = {
        userId: USER,
        organizationId: ORG,
        scope: "organization" as const,
        workspaceId: undefined,
      };
      for (const id of [ORG_CONN, ORG_SECRET]) {
        await expect(items.getItem(caller, id)).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
        await expect(
          items.getItemPermissions(caller, id),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(
          items.putItemPermissions(caller, id, { item: "allow", tools: [] }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
      }
      expect(asked).toEqual([]);
      expect(await allRuleRows()).toBe(0);
    });
  },
);

describe.skipIf(!PROOF_URL)(
  "the writer of an item's default rules (real PostgreSQL)",
  () => {
    const P2 = "svdef-";
    const D_ORG = `${P2}org`;
    const D_VAULT = `${P2}vault`;
    const D_USER = `${P2}user`;
    const D_AGENT = `${P2}agent`;
    const D_CONN = `${P2}org-conn`;
    const D_SECRET = `${P2}org-secret`;
    const scopeBase = { scope: "workspace" as const, workspaceId: D_VAULT };

    let perm: typeof import("./permission-service");
    let policy: typeof import("./policy-service");
    let defaults: typeof import("./item-default-permissions");
    let connections: typeof import("./connection-service");
    let spy: { mockRestore: () => void };

    const clean = async () => {
      await db.auditLog.deleteMany({ where: { workspaceId: D_VAULT } });
      await db.policyRuleV2.deleteMany({ where: { workspaceId: D_VAULT } });
      await db.agentProfile.deleteMany({ where: { organizationId: D_ORG } });
      await db.agent.deleteMany({ where: { workspaceId: D_VAULT } });
      await db.appConnection.deleteMany({ where: { id: { startsWith: P2 } } });
      // The app a case connects in the vault has an id of its own.
      await db.appConnection.deleteMany({ where: { workspaceId: D_VAULT } });
      await db.secret.deleteMany({ where: { id: { startsWith: P2 } } });
      await db.workspace.deleteMany({ where: { id: D_VAULT } });
      await db.accessProfile.deleteMany({ where: { organizationId: D_ORG } });
      await db.organization.deleteMany({ where: { id: D_ORG } });
      await db.user.deleteMany({ where: { id: D_USER } });
    };

    const read = async (item: import("./permission-service").PermissionItem) =>
      perm.itemPermissionsFrom(
        item,
        await perm.loadVaultPermissionRules(D_ORG, D_VAULT),
      );

    /** The tools a rule on the item names itself, sorted. */
    const named = async (item: import("./permission-service").PermissionItem) =>
      [
        ...perm.toolsWithOwnRow(
          item,
          await perm.loadVaultPermissionRules(D_ORG, D_VAULT),
        ),
      ].sort();

    const writeToolsOf = (provider: string) =>
      [...perm.toolClassesOf(provider)]
        .filter(([, c]) => c === "write")
        .map(([tool]) => tool)
        .sort();

    const writeDefault = (
      item: import("./permission-service").PermissionItem,
    ) =>
      db.$transaction(async (tx) => {
        await policy.lockScope(tx, scopeBase);
        await defaults.writeItemDefaultPermissionsInTx(
          tx,
          D_ORG,
          D_VAULT,
          item,
          D_USER,
        );
        await policy.publishDraftInTx(tx, scopeBase, D_USER);
      });

    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      ({ db } = await import("@onecli/db"));
      (await import("../edition-defaults")).ensureEditionDefaults();
      grants = await import("./grants-service");
      perm = await import("./permission-service");
      policy = await import("./policy-service");
      defaults = await import("./item-default-permissions");
      connections = await import("./connection-service");
      spy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => new Response("{}"));
    });

    afterAll(async () => {
      await clean();
      spy.mockRestore();
    });

    beforeEach(async () => {
      const providers = await import("../providers");
      providers.initRuleActionGate({ assertAllowed: async () => {} });
      providers.initPolicyValidator({ validate: async () => {} });
      await clean();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service");
      await db.user.create({
        data: { id: D_USER, email: `${D_USER}@x.test`, externalAuthId: D_USER },
      });
      await db.organization.create({
        data: { id: D_ORG, name: D_ORG, slug: D_ORG },
      });
      await db.workspace.create({
        data: {
          id: D_VAULT,
          name: D_VAULT,
          slug: D_VAULT,
          organizationId: D_ORG,
          accessProfile: vaultAccessProfileCreate(D_ORG),
        },
      });
      const { profileId } = await db.accessProfileVault.findFirstOrThrow({
        where: { vaultId: D_VAULT },
      });
      await db.agent.create({
        data: {
          id: D_AGENT,
          workspaceId: D_VAULT,
          name: D_AGENT,
          identifier: D_AGENT,
        },
      });
      await db.agentProfile.create({
        data: { agentId: D_AGENT, profileId, organizationId: D_ORG },
      });
      await db.appConnection.create({
        data: {
          id: D_CONN,
          workspaceId: null,
          organizationId: D_ORG,
          provider: "attio",
          label: D_CONN,
          scope: "organization",
          status: "connected",
        },
      });
      await db.secret.create({
        data: {
          id: D_SECRET,
          workspaceId: null,
          organizationId: D_ORG,
          scope: "organization",
          name: "org-k",
          type: "generic",
          encryptedValue: "x",
          hostPattern: "api.example.com",
        },
      });
    });

    it("a key starts at always allow", async () => {
      const item = { table: "secret" as const, id: D_SECRET };
      expect((await read(item)).item).toBeNull();
      await writeDefault(item);
      expect(await read(item)).toEqual({ item: "allow", tools: [] });
    });

    it("an app starts with what a new connect writes on the vault's own app, every tool named and allowed", async () => {
      // The reference: the product's own connect, in the vault.
      const made = await connections.createConnection(
        { workspaceId: D_VAULT },
        "attio",
        { access_token: "tok-shared-default" },
        { userId: D_USER },
      );
      const own = {
        table: "connection" as const,
        id: made.id,
        provider: "attio",
      };
      const reference = await read(own);
      expect(reference.item).toBe("allow");
      expect(reference.tools.every((t) => t.level === "allow")).toBe(true);
      const writes = writeToolsOf("attio");
      expect(writes.length).toBeGreaterThan(0);

      const item = {
        table: "connection" as const,
        id: D_CONN,
        provider: "attio",
      };
      await writeDefault(item);
      expect(await read(item)).toEqual(reference);
      // The levels alone cannot tell the two defaults apart: a tool with
      // no row of its own reads at the item's level, the same "allow".
      // What differs is the rows, and the approval card names a tool only
      // from a row that lists it.
      const rows = await named(item);
      expect(rows).toEqual(await named(own));
      expect(rows).toEqual(expect.arrayContaining(writes));
    });

    it("the default holds nothing for approval", async () => {
      const item = {
        table: "connection" as const,
        id: D_CONN,
        provider: "attio",
      };
      await writeDefault(item);
      const got = await read(item);
      expect(got.item).toBe("allow");
      for (const tool of got.tools) {
        expect(tool.level, tool.tool).toBe("allow");
      }
      expect(await named(item)).toEqual(
        [...perm.toolClassesOf("attio").keys()].sort(),
      );
      expect(
        await db.policyRuleV2.count({
          where: { workspaceId: D_VAULT, requireApproval: true },
        }),
      ).toBe(0);
    });

    it("an app with no tool catalog starts at allowed", async () => {
      // No tool to name, so the item's own level is all there is.
      const item = {
        table: "connection" as const,
        id: D_CONN,
        provider: "svdef-no-catalog",
      };
      expect(perm.toolClassesOf(item.provider).size).toBe(0);
      await writeDefault(item);
      expect(await read(item)).toEqual({ item: "allow", tools: [] });
    });

    it("writing it again changes nothing, and it replaces what was set before", async () => {
      const item = {
        table: "connection" as const,
        id: D_CONN,
        provider: "attio",
      };
      const rowsFor = () =>
        db.policyRuleV2.count({
          where: {
            workspaceId: D_VAULT,
            status: "draft",
            source: "permission",
            targets: { some: { appConnectionId: D_CONN } },
          },
        });
      await writeDefault(item);
      const first = await read(item);
      const rows = await rowsFor();
      await writeDefault(item);
      expect(await read(item)).toEqual(first);
      expect(await rowsFor()).toBe(rows);

      // Something else is set on the item. The default puts it back
      // (sharing again starts at the default).
      await db.$transaction(async (tx) => {
        await policy.lockScope(tx, scopeBase);
        await perm.deleteItemPermissionsInTx(tx, D_VAULT, item);
        await perm.writeItemPermissionsInTx(
          tx,
          D_ORG,
          D_VAULT,
          item,
          { item: "never", tools: [] },
          D_USER,
        );
        await policy.publishDraftInTx(tx, scopeBase, D_USER);
      });
      expect((await read(item)).item).toBe("never");
      await writeDefault(item);
      expect(await read(item)).toEqual(first);
    });
  },
);
