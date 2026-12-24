import { afterEach, describe, expect, it, vi } from "vitest";

// Who the organization's `connect-fields` route answers, on the mounted
// app, with the database and the key check stubbed: an admin or the owner
// with a session, never a key, never a member, and only for a connection
// that is this organization's own. The stub answers a row only when every
// part of the query's `where` matches it, so the fence the route sends is
// what decides. The vault route, and both on real PostgreSQL, are in
// vault-reads.pg.test.ts.

vi.hoisted(() => {
  process.env.CREDENTIAL_PEPPER_SECRET =
    "connect-fields-unit-pepper-0123456789abc";
  process.env.OAUTH_STATE_SECRET = "connect-fields-unit-secret";
});

const ORG = "org-1";
const SESSION = "Bearer a-session";
const MANAGE_KEY = `oc_key_aaaaaaaaaaaa_${"A".repeat(43)}`;
// AWS's documented example key id, built in parts.
const KEY_ID = ["AKIA", "IOSFODNN7", "EXAMPLE"].join("");
const PLANTED = "PLANTED-connect-fields-do-not-leak";

const rows = vi.hoisted(() => ({
  selects: [] as unknown[],
}));

vi.mock("@onecli/db", async () => {
  const { auditRawAsCreate, mockTransaction } =
    await import("../../testing/audit-raw-mock");
  const metadata = {
    name: "AWS",
    region: "eu-west-2",
    keyId: "AKIA...MPLE",
    accessKeyId: ["AKIA", "IOSFODNN7", "EXAMPLE"].join(""),
    secretAccessKey: "PLANTED-connect-fields-do-not-leak",
  };
  const connections: Record<string, unknown>[] = [
    {
      id: "conn-own",
      scope: "organization",
      organizationId: "org-1",
      workspaceId: null,
      deletedAt: null,
      provider: "aws",
      metadata,
    },
    {
      id: "conn-theirs",
      scope: "organization",
      organizationId: "org-2",
      workspaceId: null,
      deletedAt: null,
      provider: "aws",
      metadata,
    },
    {
      id: "conn-vault",
      scope: "workspace",
      organizationId: null,
      workspaceId: "ws-1",
      deletedAt: null,
      provider: "aws",
      metadata,
    },
    {
      id: "conn-gone",
      scope: "organization",
      organizationId: "org-1",
      workspaceId: null,
      deletedAt: new Date("2026-11-24T00:00:00Z"),
      provider: "aws",
      metadata,
    },
  ];
  const mock = {
    Prisma: { PrismaClientKnownRequestError: class extends Error {} },
    db: {
      agentSession: {
        findUnique: async () => null,
        findFirst: async () => null,
      },
      user: {
        findUnique: async () => ({ id: "user-1", email: "a@example.test" }),
      },
      organizationMember: {
        findFirst: async () => ({ organizationId: "org-1", userId: "user-1" }),
      },
      workspace: { findFirst: async () => null, findUnique: async () => null },
      auditLog: { create: async () => ({}) },
      appConnection: {
        findFirst: async ({
          where,
          select,
        }: {
          where: Record<string, unknown>;
          select: unknown;
        }) => {
          rows.selects.push(select);
          return (
            connections.find((row) =>
              Object.entries(where).every(([key, value]) => row[key] === value),
            ) ?? null
          );
        },
      },
    },
  };
  const db = (mock as { db: Record<string, unknown> }).db;
  db.$executeRaw ??= auditRawAsCreate(async () => ({}));
  db.$transaction ??= mockTransaction(() => db);
  return mock;
});

vi.mock("../gateway-invalidate", () => ({
  flushGatewayCache: async () => {},
}));

vi.mock("../../services/managing-key-service", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("../../services/managing-key-service")
    >();
  return {
    ...real,
    authenticateManagingKey: async (token: string) =>
      token === MANAGE_KEY
        ? {
            id: "key-m",
            organizationId: "org-1",
            userId: "user-1",
            permissions: ["manage"],
            legacyWorkspaceId: null,
            legacyScope: null,
          }
        : null,
  };
});

const { createApiApp } = await import("../../app");
const { initSessionEnforcer } =
  await import("../../providers/session-enforcer");
initSessionEnforcer(async () => null);
const { initAccessCheck } = await import("../../providers/access-check");
const { fixedAccessCheck } = await import("../../testing/fixed-access-check");
initAccessCheck(fixedAccessCheck("owner"));

const app = createApiApp({
  getSession: async (request) =>
    request.headers.get("authorization") === SESSION
      ? { id: "ext-1", email: "a@example.test" }
      : null,
});

const read = (id: string, authorization = SESSION) =>
  app.request(`/v2/org/connections/${id}/connect-fields`, {
    headers: { authorization, "x-organization-id": ORG },
  });

afterEach(() => {
  initAccessCheck(fixedAccessCheck("owner"));
  rows.selects = [];
});

describe("GET /v2/org/connections/{id}/connect-fields", () => {
  it("answers the owner the fields the form fills in again, and nothing else", async () => {
    const res = await read("conn-own");
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      fields: { accessKeyId: KEY_ID, region: "eu-west-2" },
    });
    expect(text).not.toContain(PLANTED);
    // The credentials column is never asked for.
    expect(rows.selects).toEqual([{ provider: true, metadata: true }]);
  });

  it("answers an admin too", async () => {
    initAccessCheck(fixedAccessCheck("admin"));
    expect((await read("conn-own")).status).toBe(200);
  });

  it("refuses a member (403), before any connection is read", async () => {
    initAccessCheck(fixedAccessCheck("member"));
    const res = await read("conn-own");
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(KEY_ID);
    expect(rows.selects).toEqual([]);
  });

  it("refuses a key (403), whatever it may manage", async () => {
    const res = await read("conn-own", `Bearer ${MANAGE_KEY}`);
    expect(res.status).toBe(403);
    expect(await res.text()).not.toContain(KEY_ID);
    expect(rows.selects).toEqual([]);
  });

  it("refuses no session (401)", async () => {
    const res = await read("conn-own", "Bearer nobody");
    expect(res.status).toBe(401);
    expect(rows.selects).toEqual([]);
  });

  it.each([
    ["another organization's connection", "conn-theirs"],
    ["a vault's own connection", "conn-vault"],
    ["a deleted connection", "conn-gone"],
    ["an id that names nothing", "conn-none"],
  ])("answers 404 for %s, with nothing of it", async (_what, id) => {
    const res = await read(id);
    expect(res.status).toBe(404);
    const text = await res.text();
    expect(text).not.toContain(KEY_ID);
    expect(text).not.toContain("eu-west-2");
  });
});
