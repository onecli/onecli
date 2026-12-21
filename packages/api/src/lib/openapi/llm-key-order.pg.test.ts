// No edition pin: it runs in both CI lanes. A stand-in access checker (any
// member may use any vault of their organization, as vault-writes.pg.test.ts
// does) and a stand-in service link hook that shares one organization key
// with the vault keep one law in both.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * `/v2/vaults/{id}/llm-key-order` on REAL PostgreSQL: the default order,
 * a saved order, the stale and bad lists, the organization fence, the
 * 403 for a vault the caller cannot use, shared and deleted keys, and the
 * audit row of each write.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "llmorder-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const USER = `${P}user`;
const OTHER = `${P}other`;
const OUTSIDER = `${P}outsider`;
const VAULT = `${P}v`;
const LOCKED_VAULT = `${P}locked`;
const OTHER_VAULT = `${P}ov`;
// Ids picked so the id tie-break never decides a case by luck.
const API_KEY = `${P}a-api`;
const SUB_B = `${P}b-sub`;
const SUB_C = `${P}c-sub`;
const SHARED_SUB = `${P}0-shared-sub`;
const GONE = `${P}d-gone`;
const OPENAI = `${P}e-openai`;

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

const call = async (
  method: string,
  path: string,
  body?: unknown,
  user = USER,
  org = ORG,
) => {
  const res = await app.request(`/v2${path}`, {
    method,
    headers: {
      authorization: `Bearer s-${user}`,
      "x-organization-id": org,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return { status: res.status, text };
};

interface OrderEntry {
  provider: string;
  custom: boolean;
  services: { id: string; plan: string; shared: boolean; enabled: boolean }[];
}

const readOrder = async (): Promise<OrderEntry> => {
  const res = await call("GET", `/vaults/${VAULT}/llm-key-order`);
  expect(res.status).toBe(200);
  const body: { data: OrderEntry[] } = JSON.parse(res.text);
  expect(body.data.map((d) => d.provider)).toEqual(["anthropic"]);
  const [entry] = body.data;
  if (!entry) throw new Error("no anthropic entry");
  return entry;
};

const ids = (entry: OrderEntry) => entry.services.map((s) => s.id);

describe.skipIf(!PROOF_URL)("/v2 LLM key order (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.OAUTH_STATE_SECRET = ["pg-proof-cursor-secret", "0123"].join(
      "-",
    );
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    process.env.CREDENTIAL_PEPPER_SECRET ??=
      "pg-proof-credential-pepper-0123456789ab";
    // Hermetic: the gateway flush is an outbound call.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("{}", { status: 200 })),
    );
    ({ db } = await import("@onecli/db"));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    const memberOf = async (userId: string, organizationId: string) =>
      (await db.organizationMember.count({
        where: { userId, organizationId, status: { not: "suspended" } },
      })) > 0;
    app = createApiApp(
      {
        getSession: async (request) => {
          const user = (request.headers.get("authorization") ?? "").replace(
            "Bearer s-",
            "",
          );
          return [USER, OTHER, OUTSIDER].includes(user)
            ? { id: `${user}-auth`, email: `${user}@example.com` }
            : null;
        },
      },
      {
        hooks: {
          accessCheck: {
            roleOf: async (userId, organizationId) =>
              (await memberOf(userId, organizationId)) ? "owner" : null,
            // LOCKED_VAULT is used by nobody but USER.
            canUseVault: async (userId, vault) =>
              (vault.id !== LOCKED_VAULT || userId === USER) &&
              memberOf(userId, vault.organizationId),
            anotherOwnerOf: async () => null,
            seesOrgRules: async () => false,
          },
          serviceLinks: {
            linkedServiceIds: async (_client, ask) =>
              ask.vaultId === VAULT && ask.table === "secret"
                ? [SHARED_SUB]
                : [],
          },
        },
      },
    );
  });

  const clean = async () => {
    const orgs = [ORG, OTHER_ORG];
    await db.auditLog.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.vaultLlmKeyOrder.deleteMany({
      where: { organizationId: { in: orgs } },
    });
    await db.secret.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.secret.deleteMany({
      where: { workspace: { organizationId: { in: orgs } } },
    });
    await db.workspace.deleteMany({ where: { organizationId: { in: orgs } } });
    await db.organizationMember.deleteMany({
      where: { organizationId: { in: orgs } },
    });
    await db.user.deleteMany({
      where: { id: { in: [USER, OTHER, OUTSIDER] } },
    });
    await db.organization.deleteMany({ where: { id: { in: orgs } } });
  };

  const key = (
    id: string,
    over: {
      vaultId?: string | null;
      type?: string;
      oauth?: boolean;
      deleted?: boolean;
    } = {},
  ) => ({
    id,
    name: id,
    scope: over.vaultId === null ? "organization" : "workspace",
    workspaceId: over.vaultId === undefined ? VAULT : over.vaultId,
    organizationId: ORG,
    type: over.type ?? "anthropic",
    hostPattern: "api.anthropic.com",
    metadata: { authMode: over.oauth ? "oauth" : "api-key" },
    deletedAt: over.deleted ? new Date() : null,
  });

  beforeEach(async () => {
    await clean();
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const [org, users, vaults] of [
      [ORG, [USER, OUTSIDER], [VAULT, LOCKED_VAULT]],
      [OTHER_ORG, [OTHER], [OTHER_VAULT]],
    ] as const) {
      await db.organization.create({
        data: { id: org, name: org, slug: `${org}-slug` },
      });
      for (const user of users) {
        await db.user.create({
          data: {
            id: user,
            email: `${user}@example.com`,
            externalAuthId: `${user}-auth`,
          },
        });
        await db.organizationMember.create({
          data: {
            organizationId: org,
            userId: user,
            userEmail: `${user}@example.com`,
            role: "owner",
          },
        });
      }
      for (const vault of vaults) {
        await db.workspace.create({
          data: {
            id: vault,
            name: vault,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
    }
    await db.secret.createMany({
      data: [
        key(API_KEY),
        key(SUB_C, { oauth: true }),
        key(SUB_B, { oauth: true }),
        key(SHARED_SUB, { vaultId: null, oauth: true }),
        key(GONE, { oauth: true, deleted: true }),
        key(OPENAI, { type: "openai" }),
      ],
    });
  });

  afterAll(async () => {
    if (db) await clean();
    vi.unstubAllGlobals();
    await db?.$disconnect();
  });

  it("with no saved order: subscriptions, own before shared, then the API key; deleted and other providers left out", async () => {
    const entry = await readOrder();
    expect(entry.custom).toBe(false);
    expect(ids(entry)).toEqual([SUB_B, SUB_C, SHARED_SUB, API_KEY]);
    expect(entry.services.map((s) => [s.plan, s.shared])).toEqual([
      ["subscription", false],
      ["subscription", false],
      ["subscription", true],
      ["api_key", false],
    ]);
  });

  it("a saved order round trips, is audited, and DELETE goes back to the default", async () => {
    const order = [API_KEY, SHARED_SUB, SUB_C, SUB_B];
    const put = await call("PUT", `/vaults/${VAULT}/llm-key-order/anthropic`, {
      serviceIds: order,
    });
    expect(put.status).toBe(200);
    const saved: OrderEntry = JSON.parse(put.text);
    expect(saved.custom).toBe(true);
    expect(ids(saved)).toEqual(order);
    expect(ids(await readOrder())).toEqual(order);

    // A stale row of a deleted key goes with the next write.
    await db.vaultLlmKeyOrder.create({
      data: {
        organizationId: ORG,
        vaultId: VAULT,
        secretId: GONE,
        position: 9,
      },
    });
    expect(
      (await call("DELETE", `/vaults/${VAULT}/llm-key-order/anthropic`)).status,
    ).toBe(204);
    const back = await readOrder();
    expect(back.custom).toBe(false);
    expect(ids(back)).toEqual([SUB_B, SUB_C, SHARED_SUB, API_KEY]);
    expect(await db.vaultLlmKeyOrder.count({ where: { vaultId: VAULT } })).toBe(
      0,
    );

    const audit = await db.auditLog.findMany({
      where: { organizationId: ORG, resource: "workspace" },
      orderBy: { createdAt: "asc" },
    });
    expect(audit.map((a) => [a.action, a.workspaceId, a.metadata])).toEqual([
      [
        "update",
        VAULT,
        { setting: "llm-key-order", provider: "anthropic", serviceIds: order },
      ],
      [
        "update",
        VAULT,
        { setting: "llm-key-order", provider: "anthropic", serviceIds: null },
      ],
    ]);

    // Reset again, with nothing saved: 204, and nothing recorded.
    expect(
      (await call("DELETE", `/vaults/${VAULT}/llm-key-order/anthropic`)).status,
    ).toBe(204);
    expect(
      await db.auditLog.count({
        where: { organizationId: ORG, resource: "workspace" },
      }),
    ).toBe(2);
  });

  it("a key added after the read keeps the default rule below the saved ones", async () => {
    await call("PUT", `/vaults/${VAULT}/llm-key-order/anthropic`, {
      serviceIds: [API_KEY, SUB_C, SUB_B, SHARED_SUB],
    });
    await db.secret.create({ data: key(`${P}f-new`, { oauth: true }) });
    expect(ids(await readOrder())).toEqual([
      API_KEY,
      SUB_C,
      SUB_B,
      SHARED_SUB,
      `${P}f-new`,
    ]);
  });

  it("a list that is not the vault's keys is 409 and changes nothing", async () => {
    for (const serviceIds of [
      [SUB_B, SUB_C, API_KEY],
      [SUB_B, SUB_C, SHARED_SUB, API_KEY, GONE],
      [SUB_B, SUB_C, SHARED_SUB, OPENAI],
    ]) {
      const res = await call(
        "PUT",
        `/vaults/${VAULT}/llm-key-order/anthropic`,
        { serviceIds },
      );
      expect(res.status).toBe(409);
      expect(JSON.parse(res.text).error.code).toBe("conflict");
    }
    expect(await db.vaultLlmKeyOrder.count({ where: { vaultId: VAULT } })).toBe(
      0,
    );
    expect(await db.auditLog.count({ where: { organizationId: ORG } })).toBe(0);
  });

  it("a vault with more keys than a page saves its whole order, its own keys read through the vault", async () => {
    // Made as the API makes a vault's key: no organization of its own.
    await db.secret.createMany({
      data: Array.from({ length: 101 }, (_, i) => ({
        ...key(`${P}many-${String(i).padStart(3, "0")}`),
        organizationId: null,
      })),
    });
    const all = ids(await readOrder());
    expect(all).toHaveLength(105);
    const order = [...all].reverse();
    const put = await call("PUT", `/vaults/${VAULT}/llm-key-order/anthropic`, {
      serviceIds: order,
    });
    expect(put.status).toBe(200);
    expect(ids(await readOrder())).toEqual(order);
  });

  it("an empty list, a duplicate, or another provider is 422", async () => {
    const path = `/vaults/${VAULT}/llm-key-order`;
    for (const [url, serviceIds] of [
      [`${path}/anthropic`, []],
      [`${path}/anthropic`, [SUB_B, SUB_B, SUB_C, SHARED_SUB, API_KEY]],
      [`${path}/openai`, [OPENAI]],
    ] as const) {
      const res = await call("PUT", url, { serviceIds });
      expect(res.status).toBe(422);
      expect(JSON.parse(res.text).error.code).toBe("validation_failed");
    }
    expect((await call("DELETE", `${path}/openai`)).status).toBe(422);
  });

  it("another organization's vault is 404, a vault the caller cannot use is 403", async () => {
    for (const [method, url, body] of [
      ["GET", `/vaults/${VAULT}/llm-key-order`, undefined],
      [
        "PUT",
        `/vaults/${VAULT}/llm-key-order/anthropic`,
        { serviceIds: [SUB_B, SUB_C, SHARED_SUB, API_KEY] },
      ],
      ["DELETE", `/vaults/${VAULT}/llm-key-order/anthropic`, undefined],
    ] as const) {
      expect((await call(method, url, body, OTHER, OTHER_ORG)).status).toBe(
        404,
      );
    }
    const locked = `/vaults/${LOCKED_VAULT}/llm-key-order`;
    expect((await call("GET", locked, undefined, OUTSIDER)).status).toBe(403);
    expect(
      (await call("DELETE", `${locked}/anthropic`, undefined, OUTSIDER)).status,
    ).toBe(403);
    // A refusal may be logged, but nothing is written.
    expect(
      await db.auditLog.count({
        where: { organizationId: ORG, resource: "workspace" },
      }),
    ).toBe(0);
  });
});
