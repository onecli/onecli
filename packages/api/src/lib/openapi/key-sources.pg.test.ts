// No edition pin: it runs in both CI lanes. A stand-in access check keeps
// one law in both: an owner manages every vault of their organization, a
// member only uses them.
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { holdVaultLock } from "../../testing/hold-vault-lock.js";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";

/**
 * Keys that read their value from a source, on REAL PostgreSQL: create,
 * a new value, a move and the list's `source` filter. What must hold:
 * pointing a key at an item is for who manages the vault, from a source
 * connected to that vault; the row keeps a reference and never a value;
 * a pasted value stays for whoever uses the vault; the gateway is never
 * asked for a value by these writes.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2keysrc-";
const ORG = `${P}org`;
const OTHER_ORG = `${P}other-org`;
const OWNER = `${P}owner`;
const MEMBER = `${P}member`;
const OTHER = `${P}other`;
const USERS = [OWNER, MEMBER, OTHER];
const V1 = `${P}v1`;
const V2 = `${P}v2`;
const OV = `${P}ov`;
const VAULTS = [V1, V2, OV];
const GATEWAY = "http://gateway.internal.test";
const PLANTED = "PLANTED-key-source-value-do-not-leak";
const OP_REF = "op://Engineering/Stripe/credential";
const BW_REF = "bw://3f2c9a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c";

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

/** Every call these writes make to the gateway's source door. */
let sourceDoorCalls: string[] = [];

const H = (user = OWNER, org = ORG) => ({
  authorization: `Bearer s-${user}`,
  "x-organization-id": org,
  "content-type": "application/json",
});

const send = (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = H(),
) =>
  app.request(`/v2${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: { field: string; issue: string }[];
  };
}

const errorOf = async (res: Response) =>
  ((await res.json()) as ErrorBody).error;

const apiKey = (extra: Record<string, unknown>) => ({
  kind: "api_key",
  name: "Stripe",
  hostPattern: "api.stripe.com",
  injectionConfig: {
    headerName: "Authorization",
    valueFormat: "Bearer {value}",
  },
  ...extra,
});

const opSource = {
  provider: "onepassword",
  ref: OP_REF,
  label: ["Engineering", "Stripe", "credential"],
};

/** Resolves once another connection waits on an advisory (vault) lock. */
const waitForAdvisoryLockWaiter = async () => {
  for (let tries = 0; tries < 100; tries += 1) {
    const [row] = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`;
    if ((row?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("the move never waited for the vault's lock");
};

describe.skipIf(!PROOF_URL)(
  "/v2 keys read from a source (real PostgreSQL)",
  () => {
    beforeAll(async () => {
      process.env.DATABASE_URL = PROOF_URL;
      process.env.CREDENTIAL_PEPPER_SECRET =
        "pg-proof-credential-pepper-0123456789ab";
      process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
      // A pasted value is sealed with a test key.
      process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString(
        "base64",
      );
      process.env.GATEWAY_INTERNAL_SECRET = "internal".repeat(5);
      process.env.GATEWAY_INTERNAL_URL = GATEWAY;
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
          const url = input instanceof Request ? input.url : String(input);
          if (url.startsWith(`${GATEWAY}/internal/sources/`)) {
            sourceDoorCalls.push(url);
          }
          return new Response("{}", {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }),
      );
      ({ db } = await import("@onecli/db"));
      const { createApiApp } = await import("../../app.js");
      const { initSessionEnforcer } =
        await import("../../providers/session-enforcer.js");
      initSessionEnforcer(async () => null);
      const roleOf = async (userId: string, organizationId: string) =>
        (
          await db.organizationMember.findFirst({
            where: { userId, organizationId, status: { not: "suspended" } },
            select: { role: true },
          })
        )?.role ?? null;
      app = createApiApp(
        {
          getSession: async (request) => {
            const user = (request.headers.get("authorization") ?? "").replace(
              "Bearer s-",
              "",
            );
            return USERS.includes(user)
              ? { id: `${user}-auth`, email: `${user}@example.com` }
              : null;
          },
        },
        {
          hooks: {
            accessCheck: {
              roleOf: async (userId, organizationId) => {
                const role = await roleOf(userId, organizationId);
                return role === "owner" || role === "member" ? role : null;
              },
              canUseVault: async (userId, vault) =>
                (await roleOf(userId, vault.organizationId)) !== null,
              anotherOwnerOf: async () => null,
              seesOrgRules: async () => false,
            },
            appFilter: { getAvailableProviders: async () => null },
          },
        },
      );
    }, 120_000);

    const clean = async () => {
      const orgs = { in: [ORG, OTHER_ORG] };
      await db.auditLog.deleteMany({ where: { organizationId: orgs } });
      await db.idempotencyKey.deleteMany({ where: { organizationId: orgs } });
      await db.serviceVersion.deleteMany({ where: { organizationId: orgs } });
      await db.policyRuleV2.deleteMany({
        where: { workspaceId: { in: VAULTS } },
      });
      await db.secret.deleteMany({ where: { workspaceId: { in: VAULTS } } });
      await db.vaultConnection.deleteMany({
        where: { workspaceId: { in: VAULTS } },
      });
      await db.workspace.deleteMany({ where: { organizationId: orgs } });
      await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
      await db.organizationMember.deleteMany({
        where: { organizationId: orgs },
      });
      await db.user.deleteMany({ where: { id: { in: USERS } } });
      await db.organization.deleteMany({ where: { id: orgs } });
    };

    beforeEach(async () => {
      sourceDoorCalls = [];
      await clean();
      const { vaultAccessProfileCreate } =
        await import("../../services/access-profile-service.js");
      for (const org of [ORG, OTHER_ORG]) {
        await db.organization.create({
          data: { id: org, name: org, slug: `${org}-slug` },
        });
      }
      for (const [user, org, role] of [
        [OWNER, ORG, "owner"],
        [MEMBER, ORG, "member"],
        [OTHER, OTHER_ORG, "owner"],
      ] as const) {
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
            role,
          },
        });
      }
      for (const [id, org] of [
        [V1, ORG],
        [V2, ORG],
        [OV, OTHER_ORG],
      ] as const) {
        await db.workspace.create({
          data: {
            id,
            name: id,
            organizationId: org,
            accessProfile: vaultAccessProfileCreate(org),
          },
        });
      }
      // V1 has both sources, V2 none, OV (another organization) 1Password.
      for (const [workspaceId, provider] of [
        [V1, "onepassword"],
        [V1, "bitwarden"],
        [OV, "onepassword"],
      ] as const) {
        await db.vaultConnection.create({
          data: { workspaceId, provider, status: "paired" },
        });
      }
    });

    afterAll(async () => {
      vi.unstubAllGlobals();
      if (db) await clean();
    });

    const create = (
      body: Record<string, unknown>,
      vault = V1,
      headers: Record<string, string> = H(),
    ) => send("POST", `/vaults/${vault}/services`, body, headers);

    const created = async (body: Record<string, unknown>, vault = V1) => {
      const res = await create(body, vault);
      expect(res.status).toBe(201);
      return (await res.json()) as {
        id: string;
        name: string;
        version: number;
        source: unknown;
      };
    };

    describe("create", () => {
      it("a 1Password key keeps the reference in both columns, never a value", async () => {
        const made = await created(apiKey({ source: opSource }));
        expect(made.source).toEqual(opSource);
        const row = await db.secret.findUniqueOrThrow({
          where: { id: made.id },
        });
        expect(row).toMatchObject({
          valueSource: "onepassword",
          sourceRef: OP_REF,
          opRef: OP_REF,
          encryptedValue: null,
          metadata: { sourceLabel: opSource.label },
        });
        const version = await db.serviceVersion.findFirstOrThrow({
          where: { secretId: made.id },
        });
        expect(version.encryptedValue).toBeNull();
        expect(version.config).toMatchObject({
          valueSource: "onepassword",
          sourceRef: OP_REF,
          sourceLabel: opSource.label,
        });
        expect(sourceDoorCalls).toEqual([]);
      });

      it("a Bitwarden key keeps its reference in source_ref only", async () => {
        const made = await created(
          apiKey({ source: { provider: "bitwarden", ref: BW_REF } }),
        );
        expect(made.source).toEqual({
          provider: "bitwarden",
          ref: BW_REF,
          label: null,
        });
        const row = await db.secret.findUniqueOrThrow({
          where: { id: made.id },
        });
        expect(row).toMatchObject({
          valueSource: "bitwarden",
          sourceRef: BW_REF,
          opRef: null,
          encryptedValue: null,
        });
      });

      it("an LLM key read from a source is an API key on its provider's host", async () => {
        const made = await created({
          kind: "llm_key",
          provider: "anthropic",
          source: { provider: "bitwarden", ref: BW_REF },
        });
        expect(made.name).toBe("Anthropic API key");
        const row = await db.secret.findUniqueOrThrow({
          where: { id: made.id },
        });
        expect(row).toMatchObject({
          type: "anthropic",
          hostPattern: "api.anthropic.com",
          metadata: { authMode: "api-key" },
        });
      });

      it("a member who only uses the vault may paste a value, not point at an item", async () => {
        const refused = await create(
          apiKey({ source: opSource }),
          V1,
          H(MEMBER),
        );
        expect(refused.status).toBe(403);
        const pasted = await create(apiKey({ value: PLANTED }), V1, H(MEMBER));
        expect(pasted.status).toBe(201);
        expect(await pasted.text()).not.toContain(PLANTED);
        expect(
          await db.secret.count({
            where: { workspaceId: V1, NOT: { valueSource: "inline" } },
          }),
        ).toBe(0);
      });

      it("a source the vault has not connected answers 409 source_not_connected", async () => {
        const res = await create(apiKey({ source: opSource }), V2);
        expect(res.status).toBe(409);
        expect((await errorOf(res)).details?.[0]).toMatchObject({
          field: "source",
          issue: "source_not_connected",
        });
        expect(await db.secret.count({ where: { workspaceId: V2 } })).toBe(0);
      });

      it("another organization's vault is not found, its source no help", async () => {
        const res = await create(apiKey({ source: opSource }), OV);
        expect(res.status).toBe(404);
      });

      it("a reference that cannot be one, both or neither of value and source answer 422", async () => {
        const bad: [
          Record<string, unknown>,
          { field: string; issue: string },
        ][] = [
          [
            apiKey({
              source: { provider: "onepassword", ref: "op://only/two" },
            }),
            { field: "source.ref", issue: "invalid_ref" },
          ],
          [
            apiKey({
              source: { provider: "bitwarden", ref: "bw://../password" },
            }),
            { field: "source.ref", issue: "invalid_ref" },
          ],
          [
            apiKey({
              source: { provider: "bitwarden", ref: `${BW_REF}/password` },
            }),
            { field: "source.ref", issue: "invalid_ref" },
          ],
          [
            apiKey({ source: { provider: "lastpass", ref: "lp://x" } }),
            { field: "source.provider", issue: "invalid_value" },
          ],
          [
            apiKey({ value: PLANTED, source: opSource }),
            { field: "source", issue: "value_or_source" },
          ],
          [apiKey({}), { field: "value", issue: "value_or_source" }],
        ];
        for (const [body, detail] of bad) {
          const res = await create(body);
          expect(res.status).toBe(422);
          const text = await res.text();
          expect(text).not.toContain(PLANTED);
          expect((JSON.parse(text) as ErrorBody).error.details).toEqual([
            expect.objectContaining(detail),
          ]);
        }
        expect(await db.secret.count({ where: { workspaceId: V1 } })).toBe(0);
      });

      it("the audit row says where the value is read, never the value", async () => {
        await created(apiKey({ source: opSource }));
        const row = await db.auditLog.findFirstOrThrow({
          where: { organizationId: ORG, action: "create" },
        });
        expect(row.metadata).toMatchObject({ valueSource: "onepassword" });
      });
    });

    describe("a new value", () => {
      const put = (
        id: string,
        version: number,
        body: unknown,
        headers: Record<string, string> = H(),
      ) =>
        app.request(`/v2/services/${id}/value`, {
          method: "PUT",
          headers: { ...headers, "if-match": String(version) },
          body: JSON.stringify(body),
        });

      it("a pasted key points at an item, and back to a pasted value", async () => {
        const made = await created(apiKey({ value: PLANTED }));
        const toSource = await put(made.id, made.version, {
          source: { provider: "bitwarden", ref: BW_REF, label: ["Stripe"] },
        });
        expect(toSource.status).toBe(200);
        let row = await db.secret.findUniqueOrThrow({ where: { id: made.id } });
        expect(row).toMatchObject({
          valueSource: "bitwarden",
          sourceRef: BW_REF,
          encryptedValue: null,
          metadata: { sourceLabel: ["Stripe"] },
        });

        // Back to a pasted value: the reference and its names go.
        const back = await put(
          made.id,
          made.version + 1,
          { value: `${PLANTED}-2` },
          H(MEMBER),
        );
        expect(back.status).toBe(200);
        expect(await back.text()).not.toContain(PLANTED);
        row = await db.secret.findUniqueOrThrow({ where: { id: made.id } });
        expect(row).toMatchObject({
          valueSource: "inline",
          sourceRef: null,
          opRef: null,
        });
        expect(row.encryptedValue).not.toBeNull();
        expect(row.metadata).toBeNull();
      });

      it("a member may not point a key at an item", async () => {
        const made = await created(apiKey({ value: PLANTED }));
        const res = await put(
          made.id,
          made.version,
          { source: opSource },
          H(MEMBER),
        );
        expect(res.status).toBe(403);
        const row = await db.secret.findUniqueOrThrow({
          where: { id: made.id },
        });
        expect(row.valueSource).toBe("inline");
        expect(row.currentVersion).toBe(made.version);
      });
    });

    it("a key read from a source does not move to another vault", async () => {
      const made = await created(apiKey({ source: opSource }));
      const res = await send("PATCH", `/services/${made.id}`, { vaultId: V2 });
      expect(res.status).toBe(422);
      expect((await errorOf(res)).details?.[0]).toMatchObject({
        field: "vaultId",
        issue: "source_key_not_movable",
      });
      const row = await db.secret.findUniqueOrThrow({ where: { id: made.id } });
      expect(row.workspaceId).toBe(V1);
    });

    it("a pasted key that becomes a source key while its move waits does not move", async () => {
      const made = await created(apiKey({ value: PLANTED }));
      // The move passes its first check, then waits for the vault's lock.
      const held = await holdVaultLock(db, V1, 3_000);
      const moving = send("PATCH", `/services/${made.id}`, { vaultId: V2 });
      await waitForAdvisoryLockWaiter();
      // Meanwhile its value is pointed at an item, as a replace would.
      await db.secret.update({
        where: { id: made.id },
        data: { valueSource: "onepassword", sourceRef: OP_REF },
      });
      const res = await moving;
      await held.released;
      expect(res.status).toBe(422);
      expect((await errorOf(res)).details?.[0]).toMatchObject({
        issue: "source_key_not_movable",
      });
      const row = await db.secret.findUniqueOrThrow({ where: { id: made.id } });
      expect(row.workspaceId).toBe(V1);
    });

    it("?source= lists the keys read from that provider, and no app", async () => {
      const op = await created(apiKey({ name: "one", source: opSource }));
      const bw = await created(
        apiKey({ name: "two", source: { provider: "bitwarden", ref: BW_REF } }),
      );
      await created(apiKey({ name: "three", value: PLANTED }));
      const ids = async (query: string) => {
        const res = await send("GET", `/vaults/${V1}/services?${query}`);
        expect(res.status).toBe(200);
        return ((await res.json()) as { data: { id: string }[] }).data.map(
          (s) => s.id,
        );
      };
      expect(await ids("source=onepassword")).toEqual([op.id]);
      expect(await ids("source=bitwarden")).toEqual([bw.id]);
      const unknown = await send(
        "GET",
        `/vaults/${V1}/services?source=lastpass`,
      );
      expect(unknown.status).toBe(422);
      expect(await unknown.json()).toMatchObject({
        error: { code: "validation_failed", details: [{ field: "source" }] },
      });
    });
  },
);
