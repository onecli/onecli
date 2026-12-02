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
} from "../providers/hooks/item-link-hooks.js";

/**
 * What an agent lists as usable (`GET /v2/agents/me/items`) when the build
 * says some organization items are shared with its vault, on REAL
 * PostgreSQL through the real HTTP stack.
 *
 * The build's answer is a stand-in here, so the read's own fences are what
 * is proved: whatever ids the hook names, a row is listed only when it is
 * the agent's organization's, has the organization scope and no vault of
 * its own, and, for an app, is connected. That is the rule the gateway
 * loads a vault's shared items by, so the list is what the agent can use.
 *
 * Env-gated like the other proof suites (POLICY_PROOF_DATABASE_URL).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

const P = "agusable-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}org-2`;
const ORGS = [ORG, OTHER_ORG];
const VAULT = `${P}vault`;
const VAULT_2 = `${P}vault-2`;
const OTHER_VAULT = `${P}other-vault`;
const VAULTS = [VAULT, VAULT_2, OTHER_VAULT];
const USER = `${P}user`;
/** The vault's own. */
const OWN_KEY = `${P}own-key`;
const OWN_APP = `${P}own-app`;
/** The organization's, with no vault. */
const ORG_KEY = `${P}org-key`;
const ORG_APP = `${P}org-app`;
const ORG_APP_OFF = `${P}org-app-off`;
const ORG_KEY_UNNAMED = `${P}org-key-unnamed`;
/** Rows the hook must never be able to bring in. */
const VAULT_2_KEY = `${P}vault-2-key`;
const OTHER_ORG_KEY = `${P}other-org-key`;
const OTHER_ORG_APP = `${P}other-org-app`;
const STORED = "stored-value-4c1e9a";
const ITEMS = "/v2/agents/me/items";

let db: Db;
let app: Awaited<ReturnType<typeof import("../app.js").createApiApp>>;
let hooks: typeof import("../providers/hooks/item-link-hooks.js");
let credentials: typeof import("../lib/credentials.js");
let permissions: typeof import("./permission-service.js");
let itemService: typeof import("./item-service.js");

const asked: LinkedItemsAsk[] = [];

/** A build that names these ids for every vault it is asked about. */
const naming = (
  secretIds: string[],
  connectionIds: string[],
): Pick<ItemLinkHooks, "linkedItemIds"> => ({
  linkedItemIds: async (_client, ask) => {
    asked.push(ask);
    return ask.table === "secret" ? secretIds : connectionIds;
  },
});

interface Listed {
  status: number;
  text: string;
  data: Record<string, unknown>[];
  nextCursor: string | null;
}

const list = async (credential: string, query = ""): Promise<Listed> => {
  const res = await app.request(`${ITEMS}${query}`, {
    headers: { authorization: `Bearer ${credential}` },
  });
  const text = await res.text();
  const body = JSON.parse(text) as {
    data?: Record<string, unknown>[];
    nextCursor?: string | null;
  };
  return {
    status: res.status,
    text,
    data: body.data ?? [],
    nextCursor: body.nextCursor ?? null,
  };
};

const idsOf = (listed: Listed) => listed.data.map((item) => item.id);

/** A live agent credential in a vault, planted. */
const plantAgent = async (vaultId: string, organizationId: string) => {
  const planted = credentials.makeCredential("agent");
  const id = `${P}agent-${vaultId}`;
  const { profileId } = await db.accessProfileVault.findFirstOrThrow({
    where: { vaultId },
  });
  await db.agent.create({
    data: {
      id,
      workspaceId: vaultId,
      name: id,
      identifier: id,
      credentials: {
        create: {
          organizationId,
          tokenId: planted.tokenId,
          secretHash: planted.secretHash,
          createdVia: "session",
          createdBy: USER,
        },
      },
    },
  });
  await db.agentProfile.create({
    data: { agentId: id, profileId, organizationId },
  });
  return planted.token;
};

const allow = (
  vaultId: string,
  item: import("./permission-service.js").PermissionItem,
  level: "allow" | "ask" | "never",
) =>
  permissions.withVaultPolicyTx(vaultId, null, (tx) =>
    permissions.writeItemPermissionsInTx(
      tx,
      ORG,
      vaultId,
      item,
      { item: level, tools: [] },
      null,
    ),
  );

const reset = async () => {
  await db.auditLog.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.policyRuleV2.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.agentProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.agent.deleteMany({ where: { workspaceId: { in: VAULTS } } });
  await db.secret.deleteMany({ where: { id: { startsWith: P } } });
  await db.appConnection.deleteMany({ where: { id: { startsWith: P } } });
  await db.workspace.deleteMany({ where: { id: { in: VAULTS } } });
  await db.accessProfile.deleteMany({
    where: { organizationId: { in: ORGS } },
  });
  await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  await db.user.deleteMany({ where: { id: USER } });
};

describe.skipIf(!PROOF_URL)(
  "what an agent lists as usable, with shared items (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      // Signs list cursors. Built here: no key-shaped literal in the file.
      process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response("{}", { status: 200 })),
      );
      ({ db } = await import("@onecli/db"));
      hooks = await import("../providers/hooks/item-link-hooks.js");
      credentials = await import("../lib/credentials.js");
      permissions = await import("./permission-service.js");
      itemService = await import("./item-service.js");
      const { createApiApp } = await import("../app.js");
      const { initSessionEnforcer } =
        await import("../providers/session-enforcer.js");
      initSessionEnforcer(async () => null);
      app = createApiApp({ getSession: async () => null });
      await reset();
    });

    afterAll(async () => {
      hooks?.initItemLinkHooks(null);
      if (db) await reset();
      vi.unstubAllGlobals();
      await db?.$disconnect();
    });

    beforeEach(async () => {
      hooks.initItemLinkHooks(null);
      asked.length = 0;
      await reset();
      const { vaultAccessProfileCreate } =
        await import("./access-profile-service.js");
      await db.user.create({
        data: { id: USER, email: `${USER}@x.test`, externalAuthId: USER },
      });
      for (const id of ORGS) {
        await db.organization.create({ data: { id, name: id, slug: id } });
      }
      for (const [id, organizationId] of [
        [VAULT, ORG],
        [VAULT_2, ORG],
        [OTHER_VAULT, OTHER_ORG],
      ] as const) {
        await db.workspace.create({
          data: {
            id,
            name: id,
            slug: id,
            organizationId,
            accessProfile: vaultAccessProfileCreate(organizationId),
          },
        });
      }
      const key = (
        id: string,
        at: string,
        owner:
          | { scope: "workspace"; workspaceId: string; organizationId: string }
          | { scope: "organization"; organizationId: string },
      ) =>
        db.secret.create({
          data: {
            id,
            name: id,
            type: "generic",
            encryptedValue: STORED,
            hostPattern: `${id}.example.com`,
            createdAt: new Date(at),
            ...owner,
          },
        });
      const orgRow = (organizationId: string) =>
        ({ scope: "organization", organizationId }) as const;
      // A vault's own key carries its organization too, as the product
      // writes it, so the organization alone does not tell it apart.
      await key(OWN_KEY, "2026-03-01T00:00:00Z", {
        scope: "workspace",
        workspaceId: VAULT,
        organizationId: ORG,
      });
      await key(ORG_KEY, "2026-03-03T00:00:00Z", orgRow(ORG));
      await key(ORG_KEY_UNNAMED, "2026-03-05T00:00:00Z", orgRow(ORG));
      await key(VAULT_2_KEY, "2026-03-06T00:00:00Z", {
        scope: "workspace",
        workspaceId: VAULT_2,
        organizationId: ORG,
      });
      await key(OTHER_ORG_KEY, "2026-03-07T00:00:00Z", orgRow(OTHER_ORG));
      const connection = (
        id: string,
        at: string,
        status: string,
        owner:
          | { scope: "workspace"; workspaceId: string }
          | { scope: "organization"; organizationId: string },
      ) =>
        db.appConnection.create({
          data: {
            id,
            provider: "attio",
            label: id,
            credentials: STORED,
            status,
            connectedAt: new Date(at),
            ...owner,
          },
        });
      await connection(OWN_APP, "2026-03-02T00:00:00Z", "connected", {
        scope: "workspace",
        workspaceId: VAULT,
      });
      await connection(
        ORG_APP,
        "2026-03-04T00:00:00Z",
        "connected",
        orgRow(ORG),
      );
      await connection(
        ORG_APP_OFF,
        "2026-03-08T00:00:00Z",
        "disconnected",
        orgRow(ORG),
      );
      await connection(
        OTHER_ORG_APP,
        "2026-03-09T00:00:00Z",
        "connected",
        orgRow(OTHER_ORG),
      );
    });

    it("with no answer from the build, an agent lists its vault's own items only", async () => {
      const agent = await plantAgent(VAULT, ORG);
      const listed = await list(agent);
      expect(listed.status).toBe(200);
      expect(idsOf(listed)).toEqual([OWN_APP, OWN_KEY]);
    });

    it("the items the build names are listed with the vault's own, newest first", async () => {
      hooks.initItemLinkHooks(naming([ORG_KEY], [ORG_APP]));
      await allow(VAULT, { table: "secret", id: ORG_KEY }, "ask");
      await allow(
        VAULT,
        { table: "connection", id: ORG_APP, provider: "attio" },
        "allow",
      );
      const agent = await plantAgent(VAULT, ORG);
      const listed = await list(agent);
      expect(idsOf(listed)).toEqual([ORG_APP, ORG_KEY, OWN_APP, OWN_KEY]);
      expect(listed.nextCursor).toBeNull();
      const byId = new Map(listed.data.map((item) => [item.id, item]));
      // The same shape as an own item, with this vault's permission.
      expect(byId.get(ORG_KEY)).toEqual({
        id: ORG_KEY,
        kind: "api_key",
        name: ORG_KEY,
        service: null,
        hosts: [`${ORG_KEY}.example.com`],
        allows: ["read", "write"],
        needsApproval: true,
        state: "working",
        example: expect.stringContaining(`https://${ORG_KEY}.example.com/`),
      });
      expect(byId.get(ORG_APP)).toMatchObject({
        kind: "app",
        name: ORG_APP,
        service: "attio",
        allows: ["read", "write"],
        needsApproval: false,
        state: "working",
      });
      // An item is not marked as shared: the keys are an own item's.
      expect(Object.keys(byId.get(ORG_KEY) ?? {}).sort()).toEqual(
        Object.keys(byId.get(OWN_KEY) ?? {}).sort(),
      );
    });

    it("a shared item with no permission on the vault is listed and allows nothing", async () => {
      hooks.initItemLinkHooks(naming([ORG_KEY], []));
      const agent = await plantAgent(VAULT, ORG);
      const listed = await list(agent);
      const shared = listed.data.find((item) => item.id === ORG_KEY);
      expect(shared).toMatchObject({ allows: [], needsApproval: false });
    });

    it("the permission read is the agent's vault's, not another vault's", async () => {
      hooks.initItemLinkHooks(naming([ORG_KEY], []));
      await allow(VAULT, { table: "secret", id: ORG_KEY }, "never");
      await allow(VAULT_2, { table: "secret", id: ORG_KEY }, "allow");
      const one = await plantAgent(VAULT, ORG);
      const two = await plantAgent(VAULT_2, ORG);
      const mine = (await list(one)).data.find((i) => i.id === ORG_KEY);
      const theirs = (await list(two)).data.find((i) => i.id === ORG_KEY);
      expect(mine?.allows).toEqual([]);
      expect(theirs?.allows).toEqual(["read", "write"]);
    });

    it("the build is asked with the credential's organization and vault, once a table", async () => {
      hooks.initItemLinkHooks(naming([], []));
      const agent = await plantAgent(VAULT, ORG);
      await app.request(
        `${ITEMS}?vault=${VAULT_2}&vaultId=${VAULT_2}&organizationId=${OTHER_ORG}`,
        {
          headers: {
            authorization: `Bearer ${agent}`,
            "x-workspace-id": VAULT_2,
            "x-organization-id": OTHER_ORG,
          },
        },
      );
      expect([...asked].sort((a, b) => a.table.localeCompare(b.table))).toEqual(
        [
          { organizationId: ORG, vaultId: VAULT, table: "connection" },
          { organizationId: ORG, vaultId: VAULT, table: "secret" },
        ],
      );
    });

    it("a shared app that is not connected is not listed, and a vault's own one is", async () => {
      hooks.initItemLinkHooks(naming([], [ORG_APP, ORG_APP_OFF]));
      await db.appConnection.update({
        where: { id: OWN_APP },
        data: { status: "disconnected" },
      });
      const agent = await plantAgent(VAULT, ORG);
      const listed = await list(agent);
      expect(idsOf(listed)).toEqual([ORG_APP, OWN_APP, OWN_KEY]);
      expect(listed.text).not.toContain(ORG_APP_OFF);
      expect(
        listed.data.map((item) => [item.id, item.state]).slice(0, 2),
      ).toEqual([
        [ORG_APP, "working"],
        [OWN_APP, "needs_reconnecting"],
      ]);
      // Connected again, it is listed.
      await db.appConnection.update({
        where: { id: ORG_APP_OFF },
        data: { status: "connected" },
      });
      expect(idsOf(await list(agent))).toContain(ORG_APP_OFF);
    });

    it("a shared item that is turned off or deleted is not listed", async () => {
      hooks.initItemLinkHooks(naming([ORG_KEY], [ORG_APP]));
      const agent = await plantAgent(VAULT, ORG);
      const all = [ORG_APP, ORG_KEY, OWN_APP, OWN_KEY];
      expect(idsOf(await list(agent))).toEqual(all);

      // Each of the four ways alone, so no filter hides behind another.
      const key = { where: { id: ORG_KEY } };
      const app = { where: { id: ORG_APP } };
      const without = (id: string) => all.filter((other) => other !== id);

      await db.secret.update({ ...key, data: { enabled: false } });
      expect(idsOf(await list(agent))).toEqual(without(ORG_KEY));
      await db.secret.update({ ...key, data: { enabled: true } });

      await db.secret.update({ ...key, data: { deletedAt: new Date() } });
      expect(idsOf(await list(agent))).toEqual(without(ORG_KEY));
      await db.secret.update({ ...key, data: { deletedAt: null } });

      await db.appConnection.update({ ...app, data: { enabled: false } });
      expect(idsOf(await list(agent))).toEqual(without(ORG_APP));
      await db.appConnection.update({ ...app, data: { enabled: true } });

      await db.appConnection.update({
        ...app,
        data: { deletedAt: new Date() },
      });
      expect(idsOf(await list(agent))).toEqual(without(ORG_APP));
      await db.appConnection.update({ ...app, data: { deletedAt: null } });

      // Back on and not deleted, both are listed again.
      expect(idsOf(await list(agent))).toEqual(all);
    });

    it("whatever the build names, only the organization's own vault-less rows are listed", async () => {
      // A build that names everything there is, for both tables.
      const every = [
        ORG_KEY,
        ORG_KEY_UNNAMED,
        VAULT_2_KEY,
        OTHER_ORG_KEY,
        OWN_KEY,
        ORG_APP,
        ORG_APP_OFF,
        OTHER_ORG_APP,
        OWN_APP,
        `${P}nothing`,
      ];
      hooks.initItemLinkHooks(naming(every, every));
      const agent = await plantAgent(VAULT, ORG);
      const listed = await list(agent);
      expect(idsOf(listed)).toEqual([
        ORG_KEY_UNNAMED,
        ORG_APP,
        ORG_KEY,
        OWN_APP,
        OWN_KEY,
      ]);
      // Another vault's own key, and another organization's rows, never.
      for (const id of [VAULT_2_KEY, OTHER_ORG_KEY, OTHER_ORG_APP]) {
        expect(listed.text, id).not.toContain(id);
      }
      // A row that got a vault of its own is no longer a shared item.
      await db.secret.update({
        where: { id: ORG_KEY },
        data: { workspaceId: VAULT_2 },
      });
      expect(idsOf(await list(agent))).not.toContain(ORG_KEY);
      // The other organization's agent, with the same build, gets its own.
      const theirs = await plantAgent(OTHER_VAULT, OTHER_ORG);
      expect(idsOf(await list(theirs))).toEqual([OTHER_ORG_APP, OTHER_ORG_KEY]);
    });

    it("pages across own and shared items with no item twice or missing", async () => {
      hooks.initItemLinkHooks(naming([ORG_KEY], [ORG_APP]));
      const agent = await plantAgent(VAULT, ORG);
      const seen: unknown[] = [];
      let query = "?limit=1";
      for (let i = 0; i < 6; i += 1) {
        const listed = await list(agent, query);
        expect(listed.status).toBe(200);
        expect(listed.data).toHaveLength(1);
        seen.push(...idsOf(listed));
        if (listed.nextCursor === null) break;
        query = `?limit=1&cursor=${encodeURIComponent(listed.nextCursor)}`;
      }
      expect(seen).toEqual([ORG_APP, ORG_KEY, OWN_APP, OWN_KEY]);
    });

    it("the list a person reads of the vault does not change", async () => {
      hooks.initItemLinkHooks(naming([ORG_KEY], [ORG_APP]));
      const first = { after: null, take: 10 };
      expect(
        (await itemService.readVaultItems(ORG, VAULT, first)).map(
          (item) => item.view.id,
        ),
      ).toEqual([OWN_APP, OWN_KEY]);
      // Control: the agent's read, asked the same way, has the shared ones.
      expect(
        (await itemService.readUsableItems(ORG, VAULT, first)).map(
          (item) => item.view.id,
        ),
      ).toEqual([ORG_APP, ORG_KEY, OWN_APP, OWN_KEY]);
    });

    it("the read refuses a vault outside the organization it is given", async () => {
      hooks.initItemLinkHooks(naming([ORG_KEY, OTHER_ORG_KEY], [ORG_APP]));
      const first = { after: null, take: 10 };
      // This organization's vault, read as the other organization: the
      // vault's own rows are not found, and only that organization's
      // vault-less rows the build named could be.
      expect(
        (await itemService.readUsableItems(OTHER_ORG, VAULT, first)).map(
          (item) => item.view.id,
        ),
      ).toEqual([OTHER_ORG_KEY]);
    });

    it("no answer holds a stored value", async () => {
      hooks.initItemLinkHooks(naming([ORG_KEY], [ORG_APP]));
      const agent = await plantAgent(VAULT, ORG);
      const listed = await list(agent);
      expect(idsOf(listed)).toHaveLength(4);
      expect(listed.text).not.toContain(STORED);
    });
  },
);
