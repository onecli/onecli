import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { proofDatabaseUrl } from "../../testing/pg-proof.js";
import type { OrgRole } from "../../providers/types.js";
import { errorBodySchema } from "./errors.js";

/**
 * A vault's image on REAL PostgreSQL through the real HTTP stack:
 *
 *   - a manager sets one (raster, by its bytes), it is audited on the
 *     vault, the vault's answers and its agents' answers carry its URL, and
 *     that URL serves it with no credential;
 *   - a new upload rotates the key, so the old URL stops serving;
 *   - a member who uses the vault without managing it, another person on a
 *     personal vault, another organization and a key are refused, and
 *     nothing changes;
 *   - a personal vault's own person may set its image;
 *   - an SVG, an empty or an oversized body is refused;
 *   - removing it, or deleting the vault, removes the row.
 *
 * Env-gated like the other proof suites (see `pg-proof.ts`).
 */

const PROOF_URL = proofDatabaseUrl();

type Db = typeof import("@onecli/db").db;

let db: Db;
type App = Awaited<ReturnType<typeof import("../../app.js").createApiApp>>;
let app: App;

const P = "v2vaultlogoproof-";
const ORG_A = `${P}org-a`;
const ORG_B = `${P}org-b`;
const OWNER = `${P}owner`;
const MEMBER = `${P}member`;
const OTHER = `${P}other-owner`;
const VAULT = `${P}vault`;
const SPARE = `${P}spare`;
const PERSONAL = `${P}personal`;
const FOREIGN = `${P}foreign`;
const AGENT = `${P}agent`;
const ORGS = [ORG_A, ORG_B];
const USERS = [OWNER, MEMBER, OTHER];
const session = (user: string) => `Bearer session-${user}`;

const PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF"),
  Buffer.from([0, 0, 0, 0]),
  Buffer.from("WEBP"),
]);
const SVG = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
);

const put = (
  user: string,
  vault: string,
  body: Buffer | undefined,
  contentType = "image/png",
  org = ORG_A,
) =>
  app.request(`/v2/vaults/${vault}/logo`, {
    method: "PUT",
    headers: {
      authorization: session(user),
      "x-organization-id": org,
      "content-type": contentType,
    },
    body: body === undefined ? undefined : new Uint8Array(body),
  });

const remove = (user: string, vault: string, org = ORG_A) =>
  app.request(`/v2/vaults/${vault}/logo`, {
    method: "DELETE",
    headers: { authorization: session(user), "x-organization-id": org },
  });

const read = async <T>(user: string, path: string): Promise<T> => {
  const res = await app.request(`/v2${path}`, {
    headers: { authorization: session(user), "x-organization-id": ORG_A },
  });
  expect(res.status).toBe(200);
  return (await res.json()) as T;
};

/** The served path of a logo URL (the app is called without its origin). */
const pathOf = (url: string) => new URL(url).pathname;

const logoOf = (vault: string) =>
  db.vaultLogo.findUnique({
    where: { vaultId: vault },
    select: { mime: true, key: true },
  });

const auditOf = () =>
  db.auditLog.findMany({
    where: { organizationId: ORG_A, service: "workspace" },
    select: { action: true, userId: true, workspaceId: true, metadata: true },
    orderBy: { createdAt: "asc" },
  });

describe.skipIf(!PROOF_URL)("/v2/vaults/{id}/logo (real PostgreSQL)", () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = PROOF_URL;
    process.env.CREDENTIAL_PEPPER_SECRET =
      "pg-proof-credential-pepper-0123456789ab";
    ({ db } = await import("@onecli/db"));
    const { createApiApp } = await import("../../app.js");
    const { initSessionEnforcer } =
      await import("../../providers/session-enforcer.js");
    initSessionEnforcer(async () => null);
    // The stored role decides: an owner manages every shared vault, a
    // member only uses them.
    const roleOf = async (
      userId: string,
      organizationId: string,
    ): Promise<OrgRole | null> => {
      const m = await db.organizationMember.findUnique({
        where: { organizationId_userId: { organizationId, userId } },
        select: { role: true, status: true },
      });
      if (!m || m.status === "suspended") return null;
      return m.role === "owner" || m.role === "admin" ? m.role : "member";
    };
    app = createApiApp(
      {
        getSession: async (request) => {
          const auth = request.headers.get("authorization") ?? "";
          const user = USERS.find((u) => auth === session(u));
          return user ? { id: `${user}-auth`, email: `${user}@ex.com` } : null;
        },
      },
      {
        sessionFreshness: {
          lastConfirmedAt: async () => new Date(Date.now() - 1_000),
          confirm: async () => "unsupported",
        },
        hooks: {
          accessCheck: {
            roleOf,
            canUseVault: async (userId, vault) =>
              (await roleOf(userId, vault.organizationId)) !== null,
            anotherOwnerOf: async () => null,
            seesOrgRules: async () => false,
          },
        },
      },
    );
  });

  const clean = async () => {
    await db.auditLog.deleteMany({ where: { organizationId: { in: ORGS } } });
    await db.managingKey.deleteMany({ where: { userId: { in: USERS } } });
    await db.agent.deleteMany({ where: { id: AGENT } });
    // The image rows go with their vault (ON DELETE CASCADE).
    await db.workspace.deleteMany({ where: { organizationId: { in: ORGS } } });
    await db.organizationMember.deleteMany({
      where: { organizationId: { in: ORGS } },
    });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.organization.deleteMany({ where: { id: { in: ORGS } } });
  };

  beforeEach(async () => {
    await clean();
    const { vaultAccessProfileCreate } =
      await import("../../services/access-profile-service.js");
    for (const org of ORGS) {
      await db.organization.create({
        data: { id: org, name: `${org}-name`, slug: `${org}-slug` },
      });
    }
    for (const user of USERS) {
      await db.user.create({
        data: {
          id: user,
          email: `${user}@ex.com`,
          name: user,
          externalAuthId: `${user}-auth`,
          emailVerified: true,
        },
      });
    }
    const member = (organizationId: string, userId: string, role: string) =>
      db.organizationMember.create({
        data: { organizationId, userId, userEmail: `${userId}@ex.com`, role },
      });
    await member(ORG_A, OWNER, "owner");
    await member(ORG_A, MEMBER, "member");
    await member(ORG_B, OTHER, "owner");
    for (const [id, org, personalUserId] of [
      [VAULT, ORG_A, null],
      [SPARE, ORG_A, null],
      [PERSONAL, ORG_A, MEMBER],
      [FOREIGN, ORG_B, null],
    ] as const) {
      await db.workspace.create({
        data: {
          id,
          name: id,
          slug: id,
          organizationId: org,
          personalUserId,
          accessProfile: vaultAccessProfileCreate(org),
        },
      });
    }
    await db.agent.create({
      data: { id: AGENT, workspaceId: VAULT, name: "bot", identifier: AGENT },
    });
  });

  afterAll(async () => {
    if (db) await clean();
    await db?.$disconnect();
  });

  it("a manager sets an image: audited on the vault, in its answers, served with no credential", async () => {
    const res = await put(OWNER, VAULT, PNG);
    expect(res.status).toBe(200);
    const { logoUrl } = (await res.json()) as { logoUrl: string };
    const stored = await logoOf(VAULT);
    expect(stored?.mime).toBe("image/png");
    expect(pathOf(logoUrl)).toBe(`/v2/vault-logos/${VAULT}/${stored?.key}`);
    expect(await auditOf()).toEqual([
      {
        action: "update",
        userId: OWNER,
        workspaceId: VAULT,
        // Ids only: never the image, nor the key that serves it.
        metadata: { vaultId: VAULT, field: "logo" },
      },
    ]);

    // Whoever uses the vault is given the URL, in every answer that draws
    // its tile: the vault, the list and its agents' vault. (The lists are
    // read by the owner: this access check lists vaults by standing.)
    const one = await read<{ logoUrl: string | null }>(
      MEMBER,
      `/vaults/${VAULT}`,
    );
    expect(one.logoUrl).toBe(logoUrl);
    const list = await read<{ data: { id: string; logoUrl: string | null }[] }>(
      OWNER,
      "/vaults",
    );
    expect(list.data.find((v) => v.id === VAULT)?.logoUrl).toBe(logoUrl);
    expect(list.data.find((v) => v.id === SPARE)?.logoUrl).toBeNull();
    const agents = await read<{
      data: { id: string; vault: { logoUrl: string | null } }[];
    }>(OWNER, "/agents");
    expect(agents.data.find((a) => a.id === AGENT)?.vault.logoUrl).toBe(
      logoUrl,
    );

    // No credential: the key in the path is the fence.
    const served = await app.request(pathOf(logoUrl));
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("content-security-policy")).toContain(
      "default-src 'none'",
    );
    expect(Buffer.from(await served.arrayBuffer()).equals(PNG)).toBe(true);
  });

  it("a new upload rotates the key: the old URL stops serving", async () => {
    const first = (await (await put(OWNER, VAULT, PNG)).json()) as {
      logoUrl: string;
    };
    const second = (await (
      await put(OWNER, VAULT, WEBP, "image/webp")
    ).json()) as { logoUrl: string };
    expect(second.logoUrl).not.toBe(first.logoUrl);
    expect((await app.request(pathOf(first.logoUrl))).status).toBe(404);
    const served = await app.request(pathOf(second.logoUrl));
    expect(served.headers.get("content-type")).toBe("image/webp");
  });

  it("the type is told by the bytes, never by the Content-Type", async () => {
    const res = await put(OWNER, VAULT, PNG, "application/octet-stream");
    expect(res.status).toBe(200);
    expect((await logoOf(VAULT))?.mime).toBe("image/png");
  });

  it("a member who uses the vault without managing it is refused 403, and nothing changes", async () => {
    const res = await put(MEMBER, VAULT, PNG);
    expect(res.status).toBe(403);
    expect(errorBodySchema.parse(await res.json()).error.code).toBe(
      "forbidden",
    );
    expect((await remove(MEMBER, VAULT)).status).toBe(403);
    expect(await logoOf(VAULT)).toBeNull();
    expect(await auditOf()).toEqual([]);
  });

  it("a personal vault's own person sets its image, though nobody manages one; nobody else can", async () => {
    const res = await put(MEMBER, PERSONAL, PNG);
    expect(res.status).toBe(200);
    const { logoUrl } = (await res.json()) as { logoUrl: string };
    expect(
      (await read<{ logoUrl: string | null }>(MEMBER, `/vaults/${PERSONAL}`))
        .logoUrl,
    ).toBe(logoUrl);

    // Even the organization's owner cannot use another person's vault.
    expect((await put(OWNER, PERSONAL, WEBP, "image/webp")).status).toBe(403);
    expect((await remove(OWNER, PERSONAL)).status).toBe(403);
    expect((await logoOf(PERSONAL))?.mime).toBe("image/png");

    expect((await remove(MEMBER, PERSONAL)).status).toBe(204);
    expect(await logoOf(PERSONAL)).toBeNull();
  });

  it("another organization's vault answers 404, and is untouched", async () => {
    expect((await put(OWNER, FOREIGN, PNG)).status).toBe(404);
    expect((await remove(OWNER, FOREIGN)).status).toBe(404);
    // Named from the other side: this organization's vault is no vault there.
    expect((await put(OTHER, VAULT, PNG, "image/png", ORG_B)).status).toBe(404);
    expect(await logoOf(FOREIGN)).toBeNull();
    expect(await logoOf(VAULT)).toBeNull();
  });

  it("a key is refused, even the owner's manage key", async () => {
    const made = await app.request("/v2/keys", {
      method: "POST",
      headers: {
        authorization: session(OWNER),
        "x-organization-id": ORG_A,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "k", permissions: ["manage"] }),
    });
    expect(made.status).toBe(201);
    const { key } = (await made.json()) as { key: string };
    const res = await app.request(`/v2/vaults/${VAULT}/logo`, {
      method: "PUT",
      headers: { authorization: `Bearer ${key}`, "content-type": "image/png" },
      body: new Uint8Array(PNG),
    });
    expect(res.status).toBe(403);
    expect(await logoOf(VAULT)).toBeNull();
  });

  it("refuses an SVG, an empty body and one over 1 MB with 422, storing nothing", async () => {
    const huge = Buffer.concat([PNG, Buffer.alloc(1024 * 1024)]);
    const cases: [Buffer | undefined, string, string][] = [
      [SVG, "image/svg+xml", "unsupported_format"],
      [Buffer.from("not an image"), "image/png", "unsupported_format"],
      [undefined, "image/png", "empty"],
      [huge, "image/png", "too_large"],
    ];
    for (const [body, type, issue] of cases) {
      const res = await put(OWNER, VAULT, body, type);
      expect(res.status).toBe(422);
      const error = errorBodySchema.parse(await res.json()).error;
      expect(error.code).toBe("validation_failed");
      expect(error.details.map((d) => d.issue)).toEqual([issue]);
    }
    expect(await logoOf(VAULT)).toBeNull();
    expect(await auditOf()).toEqual([]);
  });

  it("the read is a 404 for a wrong key, another vault or a key of the wrong shape", async () => {
    const { logoUrl } = (await (await put(OWNER, VAULT, PNG)).json()) as {
      logoUrl: string;
    };
    const key = pathOf(logoUrl).split("/").pop() ?? "";
    for (const path of [
      `/v2/vault-logos/${VAULT}/${"0".repeat(32)}`,
      `/v2/vault-logos/${SPARE}/${key}`,
      `/v2/vault-logos/${VAULT}/${key.toUpperCase()}`,
      `/v2/vault-logos/${VAULT}/not-a-key`,
    ]) {
      const res = await app.request(path);
      expect(res.status).toBe(404);
      expect(errorBodySchema.parse(await res.json()).error.code).toBe(
        "not_found",
      );
    }
  });

  it("a manager removes it: 204, audited, the URL stops serving, and again is still 204", async () => {
    const { logoUrl } = (await (await put(OWNER, VAULT, PNG)).json()) as {
      logoUrl: string;
    };
    expect((await remove(OWNER, VAULT)).status).toBe(204);
    expect(await logoOf(VAULT)).toBeNull();
    expect((await app.request(pathOf(logoUrl))).status).toBe(404);
    expect(
      (await read<{ logoUrl: string | null }>(OWNER, `/vaults/${VAULT}`))
        .logoUrl,
    ).toBeNull();
    expect((await remove(OWNER, VAULT)).status).toBe(204);
    expect((await auditOf()).map((row) => row.action)).toEqual([
      "update",
      "delete",
      "delete",
    ]);
  });

  it("deleting the vault removes its image", async () => {
    await put(OWNER, SPARE, PNG);
    const res = await app.request(`/v2/vaults/${SPARE}`, {
      method: "DELETE",
      headers: { authorization: session(OWNER), "x-organization-id": ORG_A },
    });
    expect(res.status).toBe(204);
    expect(await logoOf(SPARE)).toBeNull();
  });
});
