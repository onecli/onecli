// No edition pin: it runs in both CI lanes. The same stand-in access
// checker and service link hook as llm-key-order.pg.test.ts keep one law in
// both, and a fake gateway answers the door.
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
 * `/v2/vaults/{id}/llm-key-rests` on REAL PostgreSQL, against a fake
 * gateway that keeps rests in a map: the resting keys in the order's
 * order, asking only for keys that can move, the organization fence, the
 * wake and its audit row, the 404s that send nothing, the 503 of a gateway
 * out of reach, and the wake after a person's new value.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "llmrests-";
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
const OPENAI = `${P}e-openai`;
const LOCKED_KEY = `${P}f-locked`;
const LOCKED_KEY_2 = `${P}g-locked`;
const OTHER_KEY = `${P}h-other`;
const OTHER_KEY_2 = `${P}i-other`;

const GATEWAY = "http://gateway.llmrests.test";
const DOOR_SECRET = "llm-rests-door-secret-0123456789abcdefghij";
const AN_HOUR_MS = 3_600_000;

/** The fake gateway's rests, by `${org}:${keyId}`, as the gateway keys them. */
const rests = new Map<string, { wakesAtMs: number; reason: string | null }>();
/** What the fake gateway does: answer, refuse (401), fail (500), or not answer. */
let gatewayMode: "up" | "refused" | "500" | "down" | "timeout" = "up";

interface DoorCall {
  method: string;
  path: string;
  query: Record<string, string>;
  secret: string | null;
}

const restCalls = (): DoorCall[] =>
  vi
    .mocked(fetch)
    .mock.calls.map(([input, init]) => {
      const url = new URL(String(input));
      return {
        method: init?.method ?? "GET",
        path: url.pathname,
        query: Object.fromEntries(url.searchParams),
        secret: new Headers(init?.headers).get("x-gateway-secret"),
      };
    })
    .filter((call) => call.path.startsWith("/internal/llm-rests"));

const fakeGateway = async (
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> => {
  const url = new URL(String(input));
  if (url.pathname === "/internal/cache/invalidate") {
    return new Response('{"invalidated":1}', { status: 200 });
  }
  if (!url.pathname.startsWith("/internal/llm-rests")) {
    return new Response("{}", { status: 200 });
  }
  if (gatewayMode === "down") {
    throw new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      }),
    });
  }
  if (gatewayMode === "timeout") {
    throw new DOMException("The operation timed out.", "TimeoutError");
  }
  if (gatewayMode === "500") return new Response("{}", { status: 500 });
  if (
    gatewayMode === "refused" ||
    new Headers(init?.headers).get("x-gateway-secret") !== DOOR_SECRET
  ) {
    return new Response("{}", { status: 401 });
  }
  const org = url.searchParams.get("organizationId") ?? "";
  if (init?.method === "DELETE") {
    const keyId = decodeURIComponent(
      url.pathname.slice("/internal/llm-rests/".length),
    );
    rests.delete(`${org}:${keyId}`);
    return new Response(null, { status: 204 });
  }
  const keyIds = (url.searchParams.get("keyIds") ?? "").split(",");
  return Response.json({
    rests: keyIds.flatMap((keyId) => {
      const rest = rests.get(`${org}:${keyId}`);
      return rest ? [{ keyId, ...rest }] : [];
    }),
  });
};

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

const call = async (
  method: string,
  path: string,
  user = USER,
  org = ORG,
  extra: { body?: unknown; headers?: Record<string, string> } = {},
) => {
  const res = await app.request(`/v2${path}`, {
    method,
    headers: {
      authorization: `Bearer s-${user}`,
      "x-organization-id": org,
      ...(extra.body === undefined
        ? {}
        : { "content-type": "application/json" }),
      ...extra.headers,
    },
    ...(extra.body === undefined ? {} : { body: JSON.stringify(extra.body) }),
  });
  return { status: res.status, text: await res.text() };
};

const rest = (org: string, keyId: string, reason: string | null) => {
  const wakesAtMs = Date.now() + AN_HOUR_MS;
  rests.set(`${org}:${keyId}`, { wakesAtMs, reason });
  return new Date(wakesAtMs).toISOString();
};

const wakeAudits = () =>
  db.auditLog.findMany({
    where: { organizationId: ORG, resource: "secret", action: "update" },
    select: { workspaceId: true, userId: true, metadata: true, status: true },
  });

describe.skipIf(!PROOF_URL)("/v2 LLM key rests (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.OAUTH_STATE_SECRET = ["pg-proof-cursor-secret", "0123"].join(
      "-",
    );
    process.env.SECRET_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
    process.env.CREDENTIAL_PEPPER_SECRET ??=
      "pg-proof-credential-pepper-0123456789ab";
    // Read at module load: set before the app is imported.
    process.env.GATEWAY_INTERNAL_URL = GATEWAY;
    process.env.GATEWAY_INTERNAL_SECRET = DOOR_SECRET;
    vi.stubGlobal("fetch", vi.fn(fakeGateway));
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
      org?: string;
      type?: string;
      oauth?: boolean;
    } = {},
  ) => ({
    id,
    name: id,
    scope: over.vaultId === null ? "organization" : "workspace",
    workspaceId: over.vaultId === undefined ? VAULT : over.vaultId,
    organizationId: over.org ?? ORG,
    type: over.type ?? "anthropic",
    hostPattern: "api.anthropic.com",
    metadata: { authMode: over.oauth ? "oauth" : "api-key" },
  });

  beforeEach(async () => {
    await clean();
    rests.clear();
    gatewayMode = "up";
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
        key(OPENAI, { type: "openai" }),
        key(LOCKED_KEY, { vaultId: LOCKED_VAULT, oauth: true }),
        key(LOCKED_KEY_2, { vaultId: LOCKED_VAULT }),
        key(OTHER_KEY, { vaultId: OTHER_VAULT, org: OTHER_ORG, oauth: true }),
        key(OTHER_KEY_2, { vaultId: OTHER_VAULT, org: OTHER_ORG }),
      ],
    });
    vi.mocked(fetch).mockClear();
  });

  afterAll(async () => {
    if (db) await clean();
    vi.unstubAllGlobals();
    await db?.$disconnect();
  });

  const readRests = async () => {
    const res = await call("GET", `/vaults/${VAULT}/llm-key-rests`);
    expect(res.status).toBe(200);
    return JSON.parse(res.text) as {
      data: {
        serviceId: string;
        provider: string;
        until: string;
        reason: string | null;
      }[];
    };
  };

  it("lists the resting keys, own and shared, in the order's order, with when and why", async () => {
    const untilApi = rest(ORG, API_KEY, "no_credit");
    const untilShared = rest(ORG, SHARED_SUB, null);
    const untilB = rest(ORG, SUB_B, "plan_limit_reached");
    // Another organization's rest under the same id never shows.
    rest(OTHER_ORG, SUB_C, "rate_limited");

    expect((await readRests()).data).toEqual([
      {
        serviceId: SUB_B,
        provider: "anthropic",
        until: untilB,
        reason: "plan_limit_reached",
      },
      {
        serviceId: SHARED_SUB,
        provider: "anthropic",
        until: untilShared,
        reason: null,
      },
      {
        serviceId: API_KEY,
        provider: "anthropic",
        until: untilApi,
        reason: "no_credit",
      },
    ]);
    // One read, of the vault's turned-on Anthropic keys, in its organization.
    expect(restCalls()).toEqual([
      {
        method: "GET",
        path: "/internal/llm-rests",
        query: {
          organizationId: ORG,
          keyIds: [SUB_B, SUB_C, SHARED_SUB, API_KEY].join(","),
        },
        secret: DOOR_SECRET,
      },
    ]);
  });

  it("asks only for turned-on keys, and nothing when fewer than two are on", async () => {
    rest(ORG, SUB_B, "key_refused");
    rest(ORG, SUB_C, "rate_limited");
    // A key turned off is not sent, so its rest does not matter.
    await db.secret.update({ where: { id: SUB_C }, data: { enabled: false } });
    expect((await readRests()).data.map((r) => r.serviceId)).toEqual([SUB_B]);
    expect(restCalls()[0]?.query.keyIds).toBe(
      [SUB_B, SHARED_SUB, API_KEY].join(","),
    );

    // One key left on: it goes whatever its rest, and the gateway is not asked.
    await db.secret.updateMany({
      where: { id: { in: [SUB_B, SHARED_SUB] } },
      data: { enabled: false },
    });
    vi.mocked(fetch).mockClear();
    gatewayMode = "down";
    expect((await readRests()).data).toEqual([]);
    expect(restCalls()).toEqual([]);
  });

  it("a wake ends the rest, answers 204 every time, and is audited each time", async () => {
    rest(ORG, SUB_B, "plan_limit_reached");
    const path = `/vaults/${VAULT}/llm-key-rests/${SUB_B}`;
    expect((await call("DELETE", path)).status).toBe(204);
    expect(rests.has(`${ORG}:${SUB_B}`)).toBe(false);
    expect((await readRests()).data).toEqual([]);
    // Not resting is fine.
    expect((await call("DELETE", path)).status).toBe(204);
    expect(
      restCalls()
        .filter((c) => c.method === "DELETE")
        .map((c) => [c.path, c.query]),
    ).toEqual([
      [`/internal/llm-rests/${SUB_B}`, { organizationId: ORG }],
      [`/internal/llm-rests/${SUB_B}`, { organizationId: ORG }],
    ]);
    const audit = {
      workspaceId: VAULT,
      userId: USER,
      metadata: { serviceId: SUB_B, vaultId: VAULT, name: SUB_B, woken: true },
      status: "success",
    };
    expect(await wakeAudits()).toEqual([audit, audit]);
  });

  it("a shared key wakes from the vault it is shared with", async () => {
    rest(ORG, SHARED_SUB, "rate_limited");
    expect(
      (await call("DELETE", `/vaults/${VAULT}/llm-key-rests/${SHARED_SUB}`))
        .status,
    ).toBe(204);
    expect(rests.size).toBe(0);
  });

  it("an unknown id, an OpenAI key or another vault's key is 404, and nothing is sent", async () => {
    for (const id of [`${P}nope`, OPENAI, LOCKED_KEY, OTHER_KEY]) {
      const res = await call("DELETE", `/vaults/${VAULT}/llm-key-rests/${id}`);
      expect(res.status, id).toBe(404);
    }
    expect(restCalls()).toEqual([]);
    expect(await wakeAudits()).toEqual([]);
  });

  it("a gateway out of reach is 503 on both, and a wake it never took is audited as failed", async () => {
    rest(ORG, SUB_B, "key_refused");
    const path = `/vaults/${VAULT}/llm-key-rests/${SUB_B}`;
    const tried = (status: string) => ({
      workspaceId: VAULT,
      userId: USER,
      metadata: { serviceId: SUB_B, vaultId: VAULT, name: SUB_B, woken: true },
      status,
    });
    // Refused at connect, or refused by the gateway: nothing changed, and
    // the trail says so.
    for (const mode of ["down", "refused"] as const) {
      gatewayMode = mode;
      const read = await call("GET", `/vaults/${VAULT}/llm-key-rests`);
      expect(read.status, mode).toBe(503);
      expect(JSON.parse(read.text).error.code).toBe("unavailable");
      expect((await call("DELETE", path)).status, mode).toBe(503);
    }
    // A timeout or a 5xx may have come after the change: the row stays as
    // tried.
    for (const mode of ["timeout", "500"] as const) {
      gatewayMode = mode;
      expect((await call("DELETE", path)).status, mode).toBe(503);
    }
    expect(rests.has(`${ORG}:${SUB_B}`)).toBe(true);
    const audits = await wakeAudits();
    expect(audits.filter((row) => row.status === "failure")).toEqual([
      tried("failure"),
      tried("failure"),
    ]);
    expect(audits.filter((row) => row.status === "success")).toEqual([
      tried("success"),
      tried("success"),
      tried("success"),
      tried("success"),
    ]);
  });

  it("another organization's vault is 404, a vault the caller cannot use is 403", async () => {
    rest(ORG, SUB_B, "key_refused");
    for (const method of ["GET", "DELETE"]) {
      const path =
        method === "GET"
          ? `/vaults/${VAULT}/llm-key-rests`
          : `/vaults/${VAULT}/llm-key-rests/${SUB_B}`;
      expect((await call(method, path, OTHER, OTHER_ORG)).status).toBe(404);
    }
    const locked = `/vaults/${LOCKED_VAULT}/llm-key-rests`;
    expect((await call("GET", locked, OUTSIDER)).status).toBe(403);
    expect(
      (await call("DELETE", `${locked}/${LOCKED_KEY}`, OUTSIDER)).status,
    ).toBe(403);
    expect(restCalls()).toEqual([]);
    expect(rests.size).toBe(1);
    expect(await wakeAudits()).toEqual([]);
  });

  describe("a new value", () => {
    /** A key made through the API, so it has a sealed value and a version. */
    const made = async (type: "anthropic" | "openai") => {
      const res = await call("POST", `/vaults/${VAULT}/services`, USER, ORG, {
        body: {
          kind: "api_key",
          name: `${type}-made`,
          value: "first-value",
          hostPattern: "api.example.com",
          injectionConfig: { headerName: "x-key", valueFormat: "{value}" },
        },
      });
      expect(res.status).toBe(201);
      const id: string = JSON.parse(res.text).id;
      await db.secret.update({ where: { id }, data: { type } });
      return id;
    };

    const replace = (id: string) =>
      call("PUT", `/services/${id}/value`, USER, ORG, {
        body: { value: "second-value" },
        headers: { "if-match": '"1"' },
      });

    it("wakes a resting Anthropic key", async () => {
      const id = await made("anthropic");
      rest(ORG, id, "key_refused");
      vi.mocked(fetch).mockClear();
      const res = await replace(id);
      expect(res.status).toBe(200);
      expect(rests.has(`${ORG}:${id}`)).toBe(false);
      expect(
        restCalls().map((c) => [c.method, c.path, c.query.organizationId]),
      ).toEqual([["DELETE", `/internal/llm-rests/${id}`, ORG]]);
    });

    it("sends nothing for an OpenAI key", async () => {
      const id = await made("openai");
      vi.mocked(fetch).mockClear();
      expect((await replace(id)).status).toBe(200);
      expect(restCalls()).toEqual([]);
    });
  });
});
