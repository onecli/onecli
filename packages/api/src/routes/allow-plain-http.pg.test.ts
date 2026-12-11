/**
 * The plain-http setting over the REAL `/v1` routes on real
 * PostgreSQL. The shipping default is off, and the only way on is the
 * audited PATCH:
 *
 *  1. POST create (workspace and org secrets, an app connect) stores false.
 *  2. POST create with `allowPlainHttp: true` smuggled in still stores
 *     false: the create schemas do not know the field and strip it.
 *  3. PATCH turns it on and off: secrets at both levels, connections on
 *     `/v1/connections/:id` and its org twin. Each write is audited with a
 *     bare boolean and flushes the gateway.
 *  4. A PATCH with neither label nor the flag is a 400; a non-boolean flag
 *     is a 400 and changes nothing.
 */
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
import type { ResourceHooks } from "../providers/hooks/resource-hooks";

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: ReturnType<typeof import("../app").createApiApp>;

const P = "plainhttp-";
const ORG = `${P}org`;
const WORKSPACE = `${P}ws`;
const OWNER = `${P}owner`;
const SELF_URL = "https://api.plainhttp.test";
// The gateway's door for the api: an address and a secret of 32 characters
// or more. Built here so no key-shaped literal sits in the file.
const GATEWAY = "http://gateway.plainhttp.test";
const DOOR_SECRET = `${P}door-`.repeat(3);

const fetchMock = vi.fn(async () => new Response("{}", { status: 404 }));

const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(path, {
    method,
    headers: {
      "x-workspace-id": WORKSPACE,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    json: text ? (JSON.parse(text) as unknown) : null,
  };
};

const flushes = () =>
  fetchMock.mock.calls.filter((args: unknown[]) =>
    String(args[0]).startsWith(`${GATEWAY}/internal/cache/invalidate`),
  ).length;

const secretFlag = async (id: string) =>
  (await db.secret.findUniqueOrThrow({ where: { id } })).allowPlainHttp;
const connectionFlag = async (id: string) =>
  (await db.appConnection.findUniqueOrThrow({ where: { id } })).allowPlainHttp;

const lastAudit = async () =>
  db.auditLog.findFirstOrThrow({
    where: { userId: OWNER },
    orderBy: { createdAt: "desc" },
  });

const generic = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  type: "generic",
  value: "sk-plainhttp-value",
  hostPattern: "api.plainhttp.test",
  injectionConfig: { headerName: "x-key" },
  ...extra,
});

const cleanup = async () => {
  const scoped = {
    OR: [{ workspaceId: WORKSPACE }, { organizationId: ORG }],
  };
  await db.policyRuleV2.deleteMany({ where: scoped });
  await db.auditLog.deleteMany({ where: { userId: OWNER } });
  await db.appConnection.deleteMany({ where: scoped });
  await db.secret.deleteMany({ where: scoped });
  await db.organizationMember.deleteMany({ where: { organizationId: ORG } });
  await db.workspace.deleteMany({ where: { id: WORKSPACE } });
  await db.organization.deleteMany({ where: { id: ORG } });
  await db.user.deleteMany({ where: { id: OWNER } });
};

beforeAll(async () => {
  if (!PROOF_URL) return;
  process.env.DATABASE_URL = PROOF_URL;
  process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
  // The audit-time flush goes through the gateway's door for the api.
  process.env.GATEWAY_INTERNAL_URL = GATEWAY;
  process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
  // Hermetic: the gateway flush and any provider lookup are recorded, not sent.
  vi.stubGlobal("fetch", fetchMock);
  ({ db } = await import("@onecli/db"));
  const providers = await import("../providers");
  providers.initSelfUrl(SELF_URL);
  const { createApiApp } = await import("../app");
  // The cloud plan-quota slots, as ApiHooks: installed as the slot defaults
  // on cloud, ignored on onprem, so both lanes run the same routes.
  const resourceHooks: ResourceHooks = {
    beforeStartAgentSession: async () => {},
    beforeCreateSecret: async () => {},
    beforeCreateWorkspace: async () => {},
    workspaceLimit: async () => ({
      current: 0,
      limit: Infinity,
      plan: "enterprise",
    }),
  };
  // Edition-neutral, as cli-auth.pg.test.ts: the same suite runs in both
  // lanes, with access decided by org membership.
  const { initSessionEnforcer } =
    await import("../providers/session-enforcer.js");
  initSessionEnforcer(async () => null);
  const memberOf = async (userId: string, organizationId: string) =>
    (await db.organizationMember.count({
      where: { userId, organizationId, status: { not: "suspended" } },
    })) > 0;
  app = createApiApp(
    {
      getSession: async () => ({
        id: OWNER,
        email: `${OWNER}@example.com`,
      }),
    },
    {
      selfUrl: SELF_URL,
      hooks: {
        accessCheck: {
          roleOf: async (userId, organizationId) =>
            (await memberOf(userId, organizationId)) ? "owner" : null,
          canUseVault: (userId, vault) =>
            memberOf(userId, vault.organizationId),
          anotherOwnerOf: async () => null,
          seesOrgRules: async () => false,
        },
        connectionHooks: { beforeCreate: async () => {} },
        resourceHooks,
      },
    },
  );

  await cleanup();
  await db.organization.create({ data: { id: ORG, name: ORG, slug: ORG } });
  await db.workspace.create({
    data: { id: WORKSPACE, name: WORKSPACE, organizationId: ORG },
  });
  await db.user.create({
    data: {
      id: OWNER,
      email: `${OWNER}@example.com`,
      externalAuthId: OWNER,
    },
  });
  await db.organizationMember.create({
    data: {
      organizationId: ORG,
      userId: OWNER,
      userEmail: `${OWNER}@example.com`,
      role: "owner",
    },
  });
});

beforeEach(() => fetchMock.mockClear());

afterAll(async () => {
  if (!PROOF_URL) return;
  vi.unstubAllGlobals();
  await cleanup();
});

describe.skipIf(!PROOF_URL)(
  "the plain-http setting over the API (real PostgreSQL)",
  () => {
    it("create stores off, and a smuggled true is stripped", async () => {
      for (const path of ["/v1/secrets", "/v1/org/secrets"]) {
        const plain = await call("POST", path, generic(`${path}-plain`));
        expect(plain.status, path).toBe(201);
        expect(await secretFlag((plain.json as { id: string }).id)).toBe(false);

        const smuggled = await call(
          "POST",
          path,
          generic(`${path}-smuggled`, { allowPlainHttp: true }),
        );
        // Neither a 400 nor a pass-through: stripped.
        expect(smuggled.status, path).toBe(201);
        expect(await secretFlag((smuggled.json as { id: string }).id)).toBe(
          false,
        );
      }

      const connect = await call("POST", "/v1/apps/resend/connect", {
        fields: { apiKey: "re_plainhttp_key" },
        label: "mail@plainhttp.test",
        allowPlainHttp: true,
      });
      expect(connect.status).toBe(200);
      const id = (connect.json as { connection: { id: string } }).connection.id;
      expect(await connectionFlag(id)).toBe(false);
    });

    it("a foreign tenant's service cannot be turned on (planted control)", async () => {
      const FOREIGN_ORG = `${P}foreign-org`;
      const FOREIGN_WS = `${P}foreign-ws`;
      await db.organization.create({
        data: { id: FOREIGN_ORG, name: FOREIGN_ORG, slug: FOREIGN_ORG },
      });
      await db.workspace.create({
        data: { id: FOREIGN_WS, name: FOREIGN_WS, organizationId: FOREIGN_ORG },
      });
      try {
        const secret = await db.secret.create({
          data: {
            id: `${P}foreign-secret`,
            name: "foreign",
            type: "generic",
            scope: "workspace",
            workspaceId: FOREIGN_WS,
            hostPattern: "api.plainhttp.test",
            encryptedValue: "ciphertext",
          },
        });
        const conn = await db.appConnection.create({
          data: {
            id: `${P}foreign-conn`,
            scope: "organization",
            organizationId: FOREIGN_ORG,
            provider: "resend",
            status: "connected",
            credentials: "ciphertext",
          },
        });
        for (const path of [
          `/v1/secrets/${secret.id}`,
          `/v1/org/secrets/${secret.id}`,
        ]) {
          const res = await call("PATCH", path, { allowPlainHttp: true });
          expect(res.status, path).toBe(404);
        }
        for (const path of [
          `/v1/connections/${conn.id}`,
          `/v1/org/connections/${conn.id}`,
        ]) {
          const res = await call("PATCH", path, { allowPlainHttp: true });
          expect(res.status, path).toBe(404);
        }
        expect(await secretFlag(secret.id)).toBe(false);
        expect(await connectionFlag(conn.id)).toBe(false);
      } finally {
        await db.secret.deleteMany({ where: { workspaceId: FOREIGN_WS } });
        await db.appConnection.deleteMany({
          where: { organizationId: FOREIGN_ORG },
        });
        await db.workspace.deleteMany({ where: { id: FOREIGN_WS } });
        await db.organization.deleteMany({ where: { id: FOREIGN_ORG } });
      }
    });

    it("the audited PATCH is the way on, for secrets at both levels", async () => {
      for (const [path, scope] of [
        ["/v1/secrets", "workspace"],
        ["/v1/org/secrets", "organization"],
      ] as const) {
        const created = await call("POST", path, generic(`${path}-patch`));
        const id = (created.json as { id: string }).id;

        fetchMock.mockClear();
        const on = await call("PATCH", `${path}/${id}`, {
          allowPlainHttp: true,
        });
        expect(on.status, path).toBe(200);
        expect(await secretFlag(id)).toBe(true);
        expect(flushes(), path).toBeGreaterThan(0);
        const audit = await lastAudit();
        expect(audit.action).toBe("update");
        expect(audit.metadata).toMatchObject({
          secretId: id,
          allowPlainHttp: true,
          ...(scope === "organization" && { scope }),
        });
        expect(JSON.stringify(audit.metadata)).not.toContain(
          "sk-plainhttp-value",
        );

        expect(
          (await call("PATCH", `${path}/${id}`, { allowPlainHttp: false }))
            .status,
        ).toBe(200);
        expect(await secretFlag(id)).toBe(false);

        // A non-boolean is refused and changes nothing.
        expect(
          (await call("PATCH", `${path}/${id}`, { allowPlainHttp: "yes" }))
            .status,
        ).toBe(400);
        expect(await secretFlag(id)).toBe(false);

        // A rename alone does not touch it, and audits no flag.
        expect(
          (await call("PATCH", `${path}/${id}`, { name: `${path}-renamed` }))
            .status,
        ).toBe(200);
        expect(await secretFlag(id)).toBe(false);
        expect((await lastAudit()).metadata).not.toHaveProperty(
          "allowPlainHttp",
        );
      }
    });

    it("the audited PATCH is the way on, for connections at both levels", async () => {
      const connect = async (label: string) => {
        const res = await call("POST", "/v1/apps/resend/connect", {
          fields: { apiKey: `re_${label}` },
          label,
        });
        expect(res.status).toBe(200);
        return (res.json as { connection: { id: string } }).connection.id;
      };

      const wsId = await connect("ws@plainhttp.test");
      fetchMock.mockClear();
      const on = await call("PATCH", `/v1/connections/${wsId}`, {
        allowPlainHttp: true,
      });
      expect(on.status).toBe(200);
      expect(on.json).toMatchObject({ id: wsId, allowPlainHttp: true });
      expect(await connectionFlag(wsId)).toBe(true);
      expect(flushes()).toBeGreaterThan(0);
      expect((await lastAudit()).metadata).toMatchObject({
        connectionId: wsId,
        allowPlainHttp: true,
      });

      // The legacy alias takes the same body.
      expect(
        (
          await call("PATCH", `/v1/apps/connections/${wsId}`, {
            allowPlainHttp: false,
          })
        ).status,
      ).toBe(200);
      expect(await connectionFlag(wsId)).toBe(false);

      // The org twin.
      const orgConn = await db.appConnection.create({
        data: {
          id: `${P}org-conn`,
          scope: "organization",
          organizationId: ORG,
          provider: "resend",
          status: "connected",
          credentials: "ciphertext",
        },
      });
      expect(orgConn.allowPlainHttp).toBe(false);
      fetchMock.mockClear();
      expect(
        (
          await call("PATCH", `/v1/org/connections/${orgConn.id}`, {
            allowPlainHttp: true,
          })
        ).status,
      ).toBe(200);
      expect(await connectionFlag(orgConn.id)).toBe(true);
      expect(flushes()).toBeGreaterThan(0);
      expect((await lastAudit()).metadata).toMatchObject({
        connectionId: orgConn.id,
        scope: "organization",
        allowPlainHttp: true,
      });

      // Neither field is a 400 (the old "Label is required"); a rename
      // alone leaves the flag as it was.
      const empty = await call("PATCH", `/v1/connections/${wsId}`, {});
      expect(empty.status).toBe(400);
      expect(
        (
          await call("PATCH", `/v1/connections/${wsId}`, {
            allowPlainHttp: 1,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await call("PATCH", `/v1/connections/${wsId}`, {
            label: "renamed@plainhttp.test",
          })
        ).status,
      ).toBe(200);
      expect(await connectionFlag(wsId)).toBe(false);
    });
  },
);
