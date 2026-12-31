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
import { z } from "zod";
import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import { whileRefusingAuditRows } from "../../testing/pg-refuse-audit-rows.js";

/**
 * The source writes and reads by id, on REAL PostgreSQL, with a stand-in
 * gateway door: connect, get (with whether it works now), disconnect,
 * entries and checks. What must hold: only who manages the vault connects,
 * browses or checks; no answer and no audit row carries a token or a
 * value; another organization's source is not found.
 */

const PROOF_URL = proofDatabaseUrl();
const P = "v2srcw-";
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
const INTERNAL_SECRET = "internal".repeat(5);
const OP_TOKEN = "ops_PLANTED-token-sources-7f2a-do-not-leak";
// The shape of a Bitwarden access token, its seed the bytes 0 to 15. It signs
// in nowhere. Put together here, so the file holds no key-shaped literal.
const BW_SEED = Buffer.from([...Array(16).keys()]).toString("base64");
const BW_TOKEN = `0.00000000-0000-4000-8000-000000000001.PLANTEDbwSecret0123456789abc:${BW_SEED}`;
const GATEWAY_WORDS = "vendor said: secret ops_PLANTED is wrong";

type Db = typeof import("@onecli/db").db;
let db: Db;
let app: Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;

interface DoorCall {
  action: string;
  body: Record<string, unknown>;
}

interface Gateway {
  calls: DoorCall[];
  down: boolean;
  status: { connected: boolean; problem: string | null };
  entries: Record<string, unknown>[];
  entriesError: string | null;
  check: string;
}

/** The stand-in gateway: what it was asked, and what it answers. */
const gateway: Gateway = {
  calls: [],
  down: false,
  status: { connected: true, problem: null },
  entries: [],
  entriesError: null,
  check: "found",
};

/** A JSON body, read by a schema: no cast. */
const read = async <T>(res: Response, schema: z.ZodType<T>): Promise<T> =>
  schema.parse(await res.json());

const objectBody = z.record(z.string(), z.unknown());
const idBody = z.object({ id: z.string() });
const keyBody = z.object({ key: z.string() });
const idPage = z.object({
  data: z.array(z.object({ id: z.string() })),
  nextCursor: z.string().nullable(),
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

const refused = (status: number, code: string) =>
  json({ error: { code, message: GATEWAY_WORDS, details: [] } }, status);

/** The gateway's own work on a connect: it writes the row. */
const gatewayAnswer = async (action: string, body: Record<string, unknown>) => {
  const vaultId = String(body.vaultId);
  const provider = String(body.provider);
  switch (action) {
    case "connect": {
      const params = z.record(z.string(), z.string()).parse(body.params);
      if (params.serviceAccountToken === "rejected") {
        return refused(422, "CONNECTION_REJECTED");
      }
      await db.vaultConnection.upsert({
        where: { workspaceId_provider: { workspaceId: vaultId, provider } },
        create: {
          id: `${P}src-${vaultId}-${provider}`,
          workspaceId: vaultId,
          provider,
          name: `${provider} account`,
          status: "paired",
          connectionData: { sealed: "x" },
        },
        update: { name: `${provider} account again` },
      });
      return json({ name: `${provider} account` });
    }
    case "disconnect": {
      const { count } = await db.vaultConnection.deleteMany({
        where: { workspaceId: vaultId, provider },
      });
      return json({ disconnected: count > 0 });
    }
    case "status":
      return json(gateway.status);
    case "entries":
      if (gateway.entriesError === "RATE_LIMITED") {
        return refused(429, gateway.entriesError);
      }
      if (gateway.entriesError) return refused(404, gateway.entriesError);
      return json({ entries: gateway.entries });
    case "check":
      return json({ result: gateway.check });
    default:
      return refused(404, "NOT_FOUND");
  }
};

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

const errorOf = async (res: Response) =>
  (
    await read(
      res,
      z.object({
        error: z.object({
          code: z.string(),
          details: z.array(z.object({ issue: z.string() })).optional(),
        }),
      }),
    )
  ).error;

const connectOp = (vault = V1, headers: Record<string, string> = H()) =>
  send(
    "POST",
    `/vaults/${vault}/sources`,
    { provider: "onepassword", serviceAccountToken: OP_TOKEN },
    headers,
  );

const sourceId = (vault: string, provider: string) =>
  `${P}src-${vault}-${provider}`;

describe.skipIf(!PROOF_URL)("/v2 source writes (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    process.env.OAUTH_STATE_SECRET = "pg-proof".repeat(4);
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    process.env.GATEWAY_INTERNAL_URL = GATEWAY;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = input instanceof Request ? input.url : String(input);
        const prefix = `${GATEWAY}/internal/sources/`;
        if (!url.startsWith(prefix)) return json({});
        if (gateway.down) throw new TypeError("fetch failed");
        const action = url.slice(prefix.length);
        const raw = init?.body;
        const body = objectBody.parse(
          typeof raw === "string" ? JSON.parse(raw) : {},
        );
        gateway.calls.push({ action, body });
        return gatewayAnswer(action, body);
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
    await db.identity.deleteMany({ where: { organizationId: orgs } });
    await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
    await db.secret.deleteMany({ where: { id: { startsWith: P } } });
    await db.vaultConnection.deleteMany({
      where: { workspaceId: { in: VAULTS } },
    });
    await db.workspace.deleteMany({ where: { organizationId: orgs } });
    await db.accessProfile.deleteMany({ where: { organizationId: orgs } });
    await db.organizationMember.deleteMany({ where: { organizationId: orgs } });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.organization.deleteMany({ where: { id: orgs } });
  };

  beforeEach(async () => {
    gateway.calls = [];
    gateway.down = false;
    gateway.status = { connected: true, problem: null };
    gateway.entries = [];
    gateway.entriesError = null;
    gateway.check = "found";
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
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (db) await clean();
  });

  const makeKey = async (permissions: string[]) => {
    const res = await send("POST", "/keys", {
      name: permissions.join("-"),
      permissions,
    });
    expect(res.status).toBe(201);
    return (await read(res, keyBody)).key;
  };

  describe("connect", () => {
    it("201 when new, 200 when it replaced, audited with no token", async () => {
      const made = await connectOp();
      expect(made.status).toBe(201);
      const text = await made.text();
      expect(text).not.toContain(OP_TOKEN);
      expect(JSON.parse(text)).toMatchObject({
        id: sourceId(V1, "onepassword"),
        provider: "onepassword",
        name: "onepassword account",
        capabilities: { browse: true, search: false },
        usedBy: 0,
        sessionsCanList: false,
      });
      expect(text).not.toContain("sealed");

      const again = await connectOp();
      expect(again.status).toBe(200);
      expect((await read(again, idBody)).id).toBe(sourceId(V1, "onepassword"));

      const bw = await send("POST", `/vaults/${V1}/sources`, {
        provider: "bitwarden",
        accessToken: ` ${BW_TOKEN} `,
      });
      expect(bw.status).toBe(201);
      const bwText = await bw.text();
      expect(JSON.parse(bwText)).toMatchObject({
        capabilities: { browse: true, search: false },
      });
      expect(bwText).not.toContain("PLANTEDbwSecret");
      // The gateway got each token, trimmed, and the vault named.
      expect(gateway.calls.map((call) => call.body)).toEqual([
        {
          organizationId: ORG,
          vaultId: V1,
          provider: "onepassword",
          params: { serviceAccountToken: OP_TOKEN },
        },
        {
          organizationId: ORG,
          vaultId: V1,
          provider: "onepassword",
          params: { serviceAccountToken: OP_TOKEN },
        },
        {
          organizationId: ORG,
          vaultId: V1,
          provider: "bitwarden",
          params: { accessToken: BW_TOKEN },
        },
      ]);

      const audit = await db.auditLog.findMany({
        where: { organizationId: ORG, resource: "source" },
        orderBy: { createdAt: "asc" },
      });
      expect(audit.map((row) => row.action)).toEqual([
        "create",
        "update",
        "create",
      ]);
      // A new source has no id until the gateway writes it: its vault and
      // provider name it. A replace names the source it replaced.
      expect(audit[0]?.metadata).toMatchObject({
        vaultId: V1,
        provider: "onepassword",
      });
      expect(audit[1]?.metadata).toMatchObject({
        sourceId: sourceId(V1, "onepassword"),
        vaultId: V1,
        provider: "onepassword",
      });
      const all = JSON.stringify(
        await db.auditLog.findMany({ where: { organizationId: ORG } }),
      );
      expect(all).not.toContain(OP_TOKEN);
      expect(all).not.toContain("PLANTEDbwSecret");
    });

    it("refuses a bad body before the gateway is asked", async () => {
      for (const body of [
        { provider: "onepassword", serviceAccountToken: "   " },
        { provider: "onepassword", accessToken: BW_TOKEN },
        { provider: "bitwarden", serviceAccountToken: OP_TOKEN },
        // What the Agent Access pairing took.
        {
          provider: "bitwarden",
          pairingCode: `${"a1".repeat(32)}_${"b2".repeat(32)}`,
        },
        // Not the shape of an access token: another version, no seed, a
        // seed of the wrong length, an id that is no UUID.
        { provider: "bitwarden", accessToken: "not-a-token" },
        { provider: "bitwarden", accessToken: `1${BW_TOKEN.slice(1)}` },
        { provider: "bitwarden", accessToken: BW_TOKEN.split(":")[0] },
        {
          provider: "bitwarden",
          accessToken: `${BW_TOKEN.split(":")[0]}:AAEC`,
        },
        {
          provider: "bitwarden",
          accessToken: `0.item-1.secret:${BW_SEED}`,
        },
        { provider: "bitwarden", accessToken: BW_TOKEN, extra: 1 },
        { provider: "hashicorp", token: "x" },
      ]) {
        const res = await send("POST", `/vaults/${V1}/sources`, body);
        expect({ body, status: res.status }).toEqual({ body, status: 422 });
        // The refusal never repeats what was typed.
        expect(await res.text()).not.toContain("PLANTED");
      }
      expect(gateway.calls).toEqual([]);
    });

    it("a refused connection is 422 connection_rejected, in fixed words", async () => {
      const res = await send("POST", `/vaults/${V1}/sources`, {
        provider: "onepassword",
        serviceAccountToken: "rejected",
      });
      expect(res.status).toBe(422);
      const text = await res.text();
      expect(text).not.toContain(GATEWAY_WORDS);
      expect(JSON.parse(text)).toMatchObject({
        error: { details: [{ issue: "connection_rejected" }] },
      });
      // The attempt was recorded before the gateway was asked, and its
      // refusal after: the gateway answered, so nothing changed.
      const audit = await db.auditLog.findMany({
        where: { organizationId: ORG, resource: "source" },
        orderBy: { createdAt: "asc" },
      });
      expect(audit.map((row) => [row.action, row.status])).toEqual([
        ["create", "success"],
        ["create", "failure"],
      ]);
    });

    it("a gateway that cannot be reached is 503, and its row stays", async () => {
      gateway.down = true;
      const res = await connectOp();
      expect(res.status).toBe(503);
      expect((await errorOf(res)).code).toBe("unavailable");
      // A call that did not get its answer may have changed the source
      // (a timeout after the gateway wrote it), so the row stands alone.
      const audit = await db.auditLog.findMany({
        where: { organizationId: ORG, resource: "source" },
      });
      expect(audit.map((row) => [row.action, row.status])).toEqual([
        ["create", "success"],
      ]);
    });

    it("only who manages the vault connects, and the gateway is not asked otherwise", async () => {
      // A member uses the vault and does not manage it.
      expect((await connectOp(V1, H(MEMBER))).status).toBe(403);
      // Another organization's vault: not found.
      expect((await connectOp(OV)).status).toBe(404);
      expect((await connectOp(V1, H(OTHER, OTHER_ORG))).status).toBe(404);
      // A key that may not manage (approve only).
      const useOnly = await makeKey(["approve"]);
      expect(
        (
          await connectOp(V1, {
            authorization: `Bearer ${useOnly}`,
            "content-type": "application/json",
          })
        ).status,
      ).toBe(403);
      expect(gateway.calls).toEqual([]);
      // A machine's auth key calls as the machine: these routes are for
      // people only.
      const machine = await send("POST", `/vaults/${V1}/machines`, {
        name: "ci",
      });
      expect(machine.status).toBe(201);
      const authKey = await send(
        "POST",
        `/machines/${(await read(machine, idBody)).id}/auth-keys`,
        { name: "first" },
      );
      expect(authKey.status).toBe(201);
      const asMachine = {
        authorization: `Bearer ${(await read(authKey, keyBody)).key}`,
        "content-type": "application/json",
      };
      expect([401, 403]).toContain((await connectOp(V1, asMachine)).status);
      expect([401, 403]).toContain(
        (await send("GET", `/sources/${P}any`, undefined, asMachine)).status,
      );
      expect(gateway.calls).toEqual([]);
      // A key that may manage: connects.
      const manage = await makeKey(["manage"]);
      expect(
        (
          await connectOp(V1, {
            authorization: `Bearer ${manage}`,
            "content-type": "application/json",
          })
        ).status,
      ).toBe(201);
    });

    it("a connect whose audit row cannot be written never reaches the gateway", async () => {
      const res = await whileRefusingAuditRows(
        db,
        "v2srcw_refuse_connect",
        "NEW.resource = 'source'",
        async () => connectOp(),
      );
      expect(res.status).toBe(500);
      expect(gateway.calls).toEqual([]);
      expect(
        await db.vaultConnection.count({ where: { workspaceId: V1 } }),
      ).toBe(0);
    });

    it("a reconnect whose audit row cannot be written keeps the working connection", async () => {
      expect((await connectOp()).status).toBe(201);
      const before = await db.vaultConnection.findUniqueOrThrow({
        where: { id: sourceId(V1, "onepassword") },
      });
      gateway.calls = [];
      const res = await whileRefusingAuditRows(
        db,
        "v2srcw_refuse_reconnect",
        "NEW.resource = 'source'",
        async () => connectOp(),
      );
      expect(res.status).toBe(500);
      expect(gateway.calls).toEqual([]);
      expect(
        await db.vaultConnection.findUniqueOrThrow({
          where: { id: sourceId(V1, "onepassword") },
        }),
      ).toEqual(before);
    });
  });

  describe("get, usedBy and disconnect", () => {
    const key = (
      n: number,
      workspaceId: string,
      valueSource: string,
      deletedAt: Date | null = null,
    ) => ({
      id: `${P}key-${n}`,
      name: `key ${n}`,
      type: "generic",
      hostPattern: `k${n}.example.com`,
      scope: "workspace",
      workspaceId,
      organizationId: ORG,
      valueSource,
      encryptedValue: valueSource === "inline" ? "enc:x" : null,
      sourceRef: valueSource === "inline" ? null : `op://v/i${n}/f`,
      deletedAt,
    });

    it("usedBy counts the vault's live keys of that provider only", async () => {
      await connectOp();
      await connectOp(V2);
      await db.secret.createMany({
        data: [
          key(1, V1, "onepassword"),
          key(2, V1, "onepassword"),
          key(3, V1, "onepassword", new Date()),
          key(4, V1, "inline"),
          key(5, V1, "bitwarden"),
          key(6, V2, "onepassword"),
        ],
      });
      const list = await send("GET", `/vaults/${V1}/sources`);
      expect(
        (
          await read(
            list,
            z.object({ data: z.array(z.object({ usedBy: z.number() })) }),
          )
        ).data.map((row) => row.usedBy),
      ).toEqual([2]);
      const one = await send("GET", `/sources/${sourceId(V2, "onepassword")}`);
      expect((await read(one, z.object({ usedBy: z.number() }))).usedBy).toBe(
        1,
      );
    });

    it("get answers whether it works, and a gateway that is down is a problem, not an error", async () => {
      await connectOp();
      const id = sourceId(V1, "onepassword");
      gateway.status = { connected: false, problem: "rejected" };
      const read = await send("GET", `/sources/${id}`, undefined, H(MEMBER));
      expect(read.status).toBe(200);
      const text = await read.text();
      expect(text).not.toContain("sealed");
      expect(JSON.parse(text)).toMatchObject({
        id,
        live: { connected: false, problem: "rejected" },
      });
      gateway.down = true;
      const down = await send("GET", `/sources/${id}`);
      expect(down.status).toBe(200);
      expect(await down.json()).toMatchObject({
        live: { connected: false, problem: "unavailable" },
      });
      // Another organization's caller: not found, as an unknown id.
      for (const [path, headers] of [
        [`/sources/${id}`, H(OTHER, OTHER_ORG)],
        [`/sources/${P}nothing`, H()],
      ] as const) {
        expect((await send("GET", path, undefined, headers)).status).toBe(404);
      }
    });

    it("disconnects for who manages, audited, and leaves keys as they are", async () => {
      await connectOp();
      await db.secret.create({ data: key(1, V1, "onepassword") });
      const id = sourceId(V1, "onepassword");
      expect(
        (await send("DELETE", `/sources/${id}`, undefined, H(MEMBER))).status,
      ).toBe(403);
      expect(
        (await send("DELETE", `/sources/${id}`, undefined, H(OTHER, OTHER_ORG)))
          .status,
      ).toBe(404);
      const gone = await send("DELETE", `/sources/${id}`);
      expect(gone.status).toBe(204);
      expect(await db.vaultConnection.count({ where: { id } })).toBe(0);
      expect(
        await db.secret.count({ where: { id: `${P}key-1`, deletedAt: null } }),
      ).toBe(1);
      const audit = await db.auditLog.findFirst({
        where: { organizationId: ORG, resource: "source", action: "delete" },
      });
      expect(audit?.metadata).toMatchObject({
        sourceId: id,
        vaultId: V1,
        provider: "onepassword",
      });
    });

    it("a disconnect whose audit row cannot be written does not happen", async () => {
      await connectOp();
      const id = sourceId(V1, "onepassword");
      const res = await whileRefusingAuditRows(
        db,
        "v2srcw_refuse_disconnect",
        "NEW.resource = 'source' AND NEW.action = 'delete'",
        async () => send("DELETE", `/sources/${id}`),
      );
      expect(res.status).toBe(500);
      expect(gateway.calls.map((call) => call.action)).not.toContain(
        "disconnect",
      );
      expect(await db.vaultConnection.count({ where: { id } })).toBe(1);
    });

    it("a disconnect the gateway cannot reach is 503, and its row stays", async () => {
      await connectOp();
      const id = sourceId(V1, "onepassword");
      gateway.down = true;
      expect((await send("DELETE", `/sources/${id}`)).status).toBe(503);
      expect(await db.vaultConnection.count({ where: { id } })).toBe(1);
      // No answer is not a no: the gateway may have dropped it before the
      // answer was lost, so the row that came first stays.
      const audit = await db.auditLog.findMany({
        where: { organizationId: ORG, resource: "source", action: "delete" },
      });
      expect(audit.map((row) => row.status)).toEqual(["success"]);
    });

    it("a refused disconnect writes no row", async () => {
      await connectOp();
      const id = sourceId(V1, "onepassword");
      expect(
        (await send("DELETE", `/sources/${id}`, undefined, H(MEMBER))).status,
      ).toBe(403);
      expect(
        await db.auditLog.count({
          where: { organizationId: ORG, resource: "source", action: "delete" },
        }),
      ).toBe(0);
    });
  });

  describe("entries", () => {
    const folder = (n: number, name: string) => ({
      id: `vault-${n}`,
      kind: "folder",
      name,
      detail: null,
      ref: null,
    });

    it("pages the gateway's answer in its order, every entry once", async () => {
      await connectOp();
      const id = sourceId(V1, "onepassword");
      gateway.entries = [1, 2, 3, 4, 5].map((n) => folder(n, `Vault ${n}`));
      const seen: string[] = [];
      let cursor: string | null = null;
      let pages = 0;
      do {
        const query: string = cursor
          ? `?limit=2&cursor=${encodeURIComponent(cursor)}`
          : "?limit=2";
        const res = await send("GET", `/sources/${id}/entries${query}`);
        expect(res.status).toBe(200);
        const page = await read(res, idPage);
        seen.push(...page.data.map((row) => row.id));
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor && pages < 5);
      expect(seen).toEqual([
        "vault-1",
        "vault-2",
        "vault-3",
        "vault-4",
        "vault-5",
      ]);
      expect(pages).toBe(3);
      // A cursor of one parent does not page another.
      const first = await read(
        await send("GET", `/sources/${id}/entries?limit=1`),
        z.object({ nextCursor: z.string() }),
      );
      const crossed = await send(
        "GET",
        `/sources/${id}/entries?limit=1&parent=vault-1&cursor=${encodeURIComponent(first.nextCursor)}`,
      );
      expect(crossed.status).toBe(400);
    });

    it("a search is the gateway's: it goes there trimmed, and its answer is the page", async () => {
      await connectOp();
      const id = sourceId(V1, "onepassword");
      gateway.entries = [folder(1, "Engineering"), folder(3, "engine room")];
      const res = await send(
        "GET",
        `/sources/${id}/entries?search=${encodeURIComponent(" ENGINE ")}&parent=top`,
      );
      expect(res.status).toBe(200);
      expect((await read(res, idPage)).data.map((e) => e.id)).toEqual([
        "vault-1",
        "vault-3",
      ]);
      expect(gateway.calls.at(-1)?.body).toEqual({
        organizationId: ORG,
        vaultId: V1,
        provider: "onepassword",
        parent: "top",
        search: "ENGINE",
      });
    });

    it("Bitwarden is browsed the same way: projects, then their secrets", async () => {
      await send("POST", `/vaults/${V1}/sources`, {
        provider: "bitwarden",
        accessToken: BW_TOKEN,
      });
      const id = sourceId(V1, "bitwarden");
      const project = "aaaaaaaa-0000-4000-8000-000000000001";
      gateway.entries = [
        {
          id: "0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
          kind: "field",
          name: "OPENAI_API_KEY",
          detail: null,
          ref: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
        },
      ];
      const found = await send(
        "GET",
        `/sources/${id}/entries?parent=${project}`,
      );
      expect(found.status).toBe(200);
      expect(
        (
          await read(
            found,
            z.object({ data: z.array(z.object({ ref: z.string() })) }),
          )
        ).data,
      ).toEqual([{ ref: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c" }]);
      expect(gateway.calls.at(-1)?.body).toEqual({
        organizationId: ORG,
        vaultId: V1,
        provider: "bitwarden",
        parent: project,
      });
    });

    it("maps the gateway's refusals, never its words, and needs manage", async () => {
      await connectOp();
      const id = sourceId(V1, "onepassword");
      for (const [code, status] of [
        ["NOT_FOUND", 404],
        ["NOT_CONNECTED", 409],
        ["RATE_LIMITED", 429],
      ] as const) {
        gateway.entriesError = code;
        const res = await send("GET", `/sources/${id}/entries?parent=x`);
        expect({ code, status: res.status }).toEqual({ code, status });
        expect(await res.text()).not.toContain(GATEWAY_WORDS);
      }
      gateway.entriesError = null;
      gateway.down = true;
      expect((await send("GET", `/sources/${id}/entries`)).status).toBe(503);
      gateway.down = false;
      const calls = gateway.calls.length;
      expect(
        (await send("GET", `/sources/${id}/entries`, undefined, H(MEMBER)))
          .status,
      ).toBe(403);
      expect(
        (
          await send(
            "GET",
            `/sources/${id}/entries`,
            undefined,
            H(OTHER, OTHER_ORG),
          )
        ).status,
      ).toBe(404);
      expect(gateway.calls.length).toBe(calls);
    });
  });

  describe("checks", () => {
    const REF = "op://Engineering/OpenAI/credential";

    it("maps each result", async () => {
      await connectOp();
      const id = sourceId(V1, "onepassword");
      const check = (ref = REF, headers = H()) =>
        send("POST", `/sources/${id}/checks`, { ref }, headers);
      gateway.check = "found";
      const found = await check();
      expect(found.status).toBe(200);
      expect(await found.json()).toEqual({ found: true });
      for (const [result, status, issue] of [
        ["not_found", 422, "not_found"],
        ["not_header_safe", 422, "not_header_safe"],
        ["invalid_ref", 422, "invalid_ref"],
        ["not_connected", 409, "not_connected"],
        ["rejected", 422, "connection_rejected"],
        ["unavailable", 503, null],
        ["rate_limited", 429, null],
      ] as const) {
        gateway.check = result;
        const res = await check();
        const error = await errorOf(res);
        expect({
          result,
          status: res.status,
          issue: error.details?.[0]?.issue ?? null,
        }).toEqual({
          result,
          status,
          issue,
        });
      }
      expect(
        gateway.calls.filter((call) => call.action === "check"),
      ).toHaveLength(8);
    });

    it("a reference that cannot be one is refused before the gateway is asked", async () => {
      await connectOp();
      const id = sourceId(V1, "onepassword");
      const before = gateway.calls.length;
      const res = await send("POST", `/sources/${id}/checks`, {
        ref: "bw://0f8c2a1e-6b1d-4a6e-9f3c-1d2e3f4a5b6c",
      });
      expect(res.status).toBe(422);
      expect((await errorOf(res)).details?.[0]?.issue).toBe("invalid_ref");
      expect(gateway.calls.length).toBe(before);
      // Who only uses the vault: 403, and nothing asked.
      expect(
        (await send("POST", `/sources/${id}/checks`, { ref: REF }, H(MEMBER)))
          .status,
      ).toBe(403);
      expect(gateway.calls.length).toBe(before);
    });
  });
});
