import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../types";

// Route-level tests for the /workspaces surface as the cloud edition mounts it —
// the headless provisioning path for the org API key (list/create/rename/
// delete against the key's organization), exercising the real middleware
// chain and workspace-service against the hand-rolled @onecli/db mock.

// Made in `vi.hoisted`: the stand-in database below reads them while the
// imports are still loading. WS_A_KEY is an old key of user-1 that reaches
// ws-a only.
const { ORG_KEY, WS_A_KEY } = await vi.hoisted(async () => {
  const { oldKeyToken } = await import("../testing/old-key");
  return {
    ORG_KEY: oldKeyToken("e7", "organization"),
    WS_A_KEY: oldKeyToken("e8"),
  };
});

// Select role checks and signing keys before any import evaluates.
await vi.hoisted(async () => {
  const { installTestCapabilities } =
    await import("../testing/build-capabilities");
  installTestCapabilities(true);
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
  process.env.SECRET_ENCRYPTION_KEY = "test-oauth-state-secret";
  process.env.OAUTH_STATE_SECRET = "test-oauth-state-secret";
});

interface WorkspaceRow {
  id: string;
  name: string;
  slug: string;
  organizationId: string;
  createdByUserId: string;
  createdByUserEmail: string;
  createdAt: Date;
}

const store = vi.hoisted(() => ({
  members: [] as { organizationId: string; userId: string; role: string }[],
  workspaces: [] as {
    id: string;
    name: string;
    slug: string;
    organizationId: string;
    createdByUserId: string;
    createdByUserEmail: string;
    createdAt: Date;
  }[],
  agents: [] as { workspaceId: string }[],
  // Old keys that were hashed, each tied to the one workspace it reached.
  hashedKeys: [] as { legacyWorkspaceId: string; revokedAt: Date | null }[],
  // Each flush of one workspace the gateway was asked for, in order.
  // `rowThere` says whether the workspace still had its row at that moment.
  flushes: [] as { workspaceId: string; rowThere: boolean }[],
}));

vi.mock("@onecli/db", async () => {
  const { mockedOldKeys } = await import("../testing/old-key-mock");
  // Everything the factory uses must live inside it (vi.mock hoists above
  // top-level declarations); `store` is safe because it is vi.hoisted.
  // The routes select {id, name, slug, createdAt}; honor `select` on workspace
  // reads so the asserted response shapes match production.
  const pickWorkspace = (
    stored: (typeof store.workspaces)[number],
    select?: Record<string, boolean>,
  ) => {
    // A real row always has the column: no one's personal vault unless set.
    const row = { personalUserId: null, ...stored };
    if (!select) return row;
    return Object.fromEntries(
      Object.keys(select)
        .filter((k) => select[k])
        .map((k) => [k, row[k as keyof typeof row]]),
    );
  };

  type WorkspaceWhere = {
    id?: string | { in?: string[] };
    organizationId?: string;
    createdByUserId?: string;
    slug?: string;
    NOT?: { id?: string };
  };

  const matchWorkspace = (
    p: (typeof store.workspaces)[number],
    where: WorkspaceWhere,
  ) => {
    if (typeof where.id === "string" && p.id !== where.id) return false;
    if (where.organizationId && p.organizationId !== where.organizationId) {
      return false;
    }
    if (where.createdByUserId && p.createdByUserId !== where.createdByUserId) {
      return false;
    }
    if (where.slug && p.slug !== where.slug) return false;
    if (where.NOT?.id && p.id === where.NOT.id) return false;
    return true;
  };

  const workspaceModel = () => ({
    findMany: async ({
      where,
      select,
    }: {
      where: WorkspaceWhere;
      select?: Record<string, boolean>;
    }) =>
      store.workspaces
        .filter((p) => matchWorkspace(p, where))
        .map((p) => pickWorkspace(p, select)),
    findFirst: async ({
      where,
      select,
    }: {
      where: WorkspaceWhere;
      select?: Record<string, boolean>;
    }) => {
      const row = store.workspaces.find((p) => matchWorkspace(p, where));
      return row ? pickWorkspace(row, select) : null;
    },
    findUnique: async ({
      where,
      select,
    }: {
      where: {
        id?: string;
        organizationId_slug?: { organizationId: string; slug: string };
      };
      select?: Record<string, boolean>;
    }) => {
      const row = where.organizationId_slug
        ? store.workspaces.find(
            (p) =>
              p.organizationId === where.organizationId_slug!.organizationId &&
              p.slug === where.organizationId_slug!.slug,
          )
        : store.workspaces.find((p) => p.id === where.id);
      return row ? pickWorkspace(row, select) : null;
    },
    create: async ({
      data,
      select,
    }: {
      data: Omit<WorkspaceRow, "createdAt">;
      select?: Record<string, boolean>;
    }) => {
      const row = { ...data, createdAt: new Date() };
      store.workspaces.push(row);
      return pickWorkspace(row, select);
    },
    update: async ({
      where,
      data,
      select,
    }: {
      where: { id: string };
      data: Partial<WorkspaceRow>;
      select?: Record<string, boolean>;
    }) => {
      const row = store.workspaces.find((p) => p.id === where.id);
      if (!row) throw new Error("not found");
      Object.assign(row, data);
      return pickWorkspace(row, select);
    },
    count: async ({ where }: { where: WorkspaceWhere }) =>
      store.workspaces.filter((p) => matchWorkspace(p, where)).length,
    delete: async ({ where }: { where: { id: string } }) => {
      store.workspaces = store.workspaces.filter((p) => p.id !== where.id);
      return {};
    },
  });

  const agentModel = () => ({
    findFirst: async ({ where }: { where: { workspaceId?: string } }) =>
      store.agents.find(
        (a) => !where.workspaceId || a.workspaceId === where.workspaceId,
      ) ?? null,
    create: async ({ data }: { data: { workspaceId: string } }) => {
      store.agents.push({ workspaceId: data.workspaceId });
      return data;
    },
    deleteMany: async ({ where }: { where: { workspaceId?: string } }) => {
      store.agents = store.agents.filter(
        (a) => where.workspaceId && a.workspaceId !== where.workspaceId,
      );
      return {};
    },
  });

  const noopDeleteMany = { deleteMany: async () => ({}) };

  // Sign-in finds the two keys by their hash. `updateMany` below stays the
  // one that turns off a deleted workspace's keys: the note of a key's last
  // use names no workspace, so it matches no row there.
  const hashedKeyModel = () => ({
    ...mockedOldKeys([
      {
        id: "key-org",
        key: ORG_KEY,
        userId: "user-1",
        organizationId: "org-1",
        workspaceId: null,
      },
      {
        id: "key-ws-a",
        key: WS_A_KEY,
        userId: "user-1",
        organizationId: "org-1",
        workspaceId: "ws-a",
      },
    ]),
    updateMany: async ({
      where,
      data,
    }: {
      where: { legacyWorkspaceId: string; revokedAt: null };
      data: { revokedAt: Date };
    }) => {
      const rows = store.hashedKeys.filter(
        (k) =>
          k.legacyWorkspaceId === where.legacyWorkspaceId &&
          k.revokedAt === null,
      );
      for (const row of rows) row.revokedAt = data.revokedAt;
      return { count: rows.length };
    },
  });

  const models = () => ({
    managingKey: hashedKeyModel(),
    agent: agentModel(),
    workspace: workspaceModel(),
    organizationMember: {
      findUnique: async ({
        where,
      }: {
        where: {
          organizationId_userId: { organizationId: string; userId: string };
        };
      }) => {
        const { organizationId, userId } = where.organizationId_userId;
        return (
          store.members.find(
            (m) => m.organizationId === organizationId && m.userId === userId,
          ) ?? null
        );
      },
      // The active-membership fence in the auth middleware.
      findFirst: async ({
        where,
      }: {
        where: { organizationId?: string; userId?: string };
      }) =>
        store.members.find(
          (m) =>
            (!where.organizationId ||
              m.organizationId === where.organizationId) &&
            (!where.userId || m.userId === where.userId),
        ) ?? null,
      findMany: async ({ where }: { where: { userId?: string } }) =>
        store.members.filter((m) => !where.userId || m.userId === where.userId),
    },
    user: {
      findUnique: async () => ({ email: "admin@example.com" }),
    },
    workspaceAccess: {
      findFirst: async () => null,
    },
    auditLog: { create: async () => ({}), ...noopDeleteMany },
    requestLog: noopDeleteMany,
    policyRule: noopDeleteMany,
    agentSecret: noopDeleteMany,
    skill: noopDeleteMany,
    agentAppConnection: noopDeleteMany,
    appConnection: noopDeleteMany,
    secret: noopDeleteMany,
    appConfig: noopDeleteMany,
    vaultConnection: noopDeleteMany,
    onboardingSurvey: noopDeleteMany,
    accessProfile: noopDeleteMany,
    // The delete reads the vault's access record to clean up rules that
    // name it. None here: that cleanup is tested on real PostgreSQL.
    accessProfileVault: { findFirst: async () => null },
  });

  const db = {
    ...models(),
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(models()),
  };
  return { Prisma: {}, db };
});

vi.mock("../lib/gateway-invalidate", () => ({
  // A flush of a whole organization is not recorded: when a delete makes
  // one is proven on real PostgreSQL, where the rules are real rows.
  flushGatewayCache: async (
    scope: { organizationId: string } | { workspaceId: string },
  ) => {
    if (!("workspaceId" in scope)) return;
    const { workspaceId } = scope;
    store.flushes.push({
      workspaceId,
      rowThere: store.workspaces.some((p) => p.id === workspaceId),
    });
  },
}));

vi.mock("../lib/logger", () => {
  const logger = {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    child: () => logger,
  };
  return { logger };
});

import { createApiApp } from "../app";
import type { AccessCheck } from "../providers/access-check";

// The access check this suite runs on, as a build with teams answers it: an
// org owner or admin reaches every workspace in the org. The real one is
// private code with its own tests.
const roleIn = (userId: string, organizationId: string) =>
  store.members.find(
    (m) => m.userId === userId && m.organizationId === organizationId,
  )?.role ?? null;
const isOrgAdmin = (userId: string, organizationId: string) => {
  const role = roleIn(userId, organizationId);
  return role === "owner" || role === "admin";
};
const accessCheck: AccessCheck = {
  roleOf: async (userId, organizationId) => {
    const role = roleIn(userId, organizationId);
    return role === "owner" || role === "admin" || role === "member"
      ? role
      : null;
  },
  canUseVault: async (userId, vault) =>
    isOrgAdmin(userId, vault.organizationId),
  anotherOwnerOf: async () => null,
  seesOrgRules: async (userId, organizationId) =>
    isOrgAdmin(userId, organizationId),
};

const nullSession = { getSession: async () => null };
const orgKeyHeaders = {
  authorization: `Bearer ${ORG_KEY}`,
  "content-type": "application/json",
};

let app: Hono<ApiEnv>;

beforeAll(() => {
  // `/workspaces` is mounted by the shared block in `createApiApp` since the
  // licensing split. The access check is the only thing to pass.
  app = createApiApp(nullSession, { accessCheck });
});

beforeEach(() => {
  store.members = [
    { organizationId: "org-1", userId: "user-1", role: "owner" },
  ];
  store.workspaces = [
    {
      id: "ws-a",
      name: "Default",
      slug: "default-user-1",
      organizationId: "org-1",
      createdByUserId: "user-1",
      createdByUserEmail: "admin@example.com",
      createdAt: new Date("2026-01-01"),
    },
    {
      id: "ws-b",
      name: "Other",
      slug: "default-user-2",
      organizationId: "org-1",
      createdByUserId: "user-2",
      createdByUserEmail: "other@example.com",
      createdAt: new Date("2026-01-02"),
    },
  ];
  store.agents = [{ workspaceId: "ws-a" }];
  store.hashedKeys = [];
  store.flushes = [];
});

describe("GET /v1/workspaces (org key)", () => {
  it("lists every workspace in the org for owners", async () => {
    const res = await app.request("/v1/workspaces", { headers: orgKeyHeaders });

    expect(res.status).toBe(200);
    const workspaces = (await res.json()) as { id: string; slug: string }[];
    expect(workspaces.map((p) => p.id)).toEqual(["ws-a", "ws-b"]);
    // The CLI's resolveWorkspaceID depends on id + slug being present.
    expect(workspaces[0]).toMatchObject({ id: "ws-a", slug: "default-user-1" });
    expect(workspaces[0]).not.toHaveProperty("organizationId");
  });
});

describe("POST /v1/workspaces (org key)", () => {
  it("provisions a workspace with no agent, and hands out no key", async () => {
    const res = await app.request("/v1/workspaces", {
      method: "POST",
      headers: orgKeyHeaders,
      body: JSON.stringify({ name: "Probe User A" }),
    });

    expect(res.status).toBe(201);
    const workspace = (await res.json()) as {
      id: string;
      name: string;
      slug: string;
      apiKey: string | null;
    };
    expect(workspace).toMatchObject({
      name: "Probe User A",
      slug: "probe-user-a",
    });
    // No key comes back: a key is made by name and shown once elsewhere.
    // The field stays, empty, for clients that read it.
    expect(workspace).toHaveProperty("apiKey", null);
    expect(JSON.stringify(workspace)).not.toContain("oc_");
    // No agent is seeded — a workspace starts empty and the user creates the
    // agents they want.
    expect(store.agents.some((a) => a.workspaceId === workspace.id)).toBe(
      false,
    );
    // The creator's owner binding is seeded with the workspace (step 13c).
    const created = store.workspaces.find((p) => p.id === workspace.id) as {
      accessBindings?: unknown;
    };
    expect(created.accessBindings).toEqual({
      create: { userId: "user-1", role: "owner" },
    });
  });

  it("accepts a taken name within the shared org, with a tail on the slug", async () => {
    store.workspaces[0]!.slug = "probe-user-a";

    const res = await app.request("/v1/workspaces", {
      method: "POST",
      headers: orgKeyHeaders,
      body: JSON.stringify({ name: "Probe User A" }),
    });

    expect(res.status).toBe(201);
    const made = (await res.json()) as { name: string; slug: string };
    expect(made.name).toBe("Probe User A");
    expect(made.slug).toMatch(/^probe-user-a-[a-z0-9]{6}$/);
    // The first holder keeps the plain slug.
    expect(store.workspaces[0]!.slug).toBe("probe-user-a");
  });

  it("rejects an org key whose user dropped below admin (the demotion re-check)", async () => {
    store.members = [
      { organizationId: "org-1", userId: "user-1", role: "member" },
    ];

    const res = await app.request("/v1/workspaces", {
      method: "POST",
      headers: orgKeyHeaders,
      body: JSON.stringify({ name: "Nope" }),
    });

    expect(res.status).toBe(401);
    expect(store.workspaces).toHaveLength(2);
  });
});

describe("PATCH + DELETE /v1/workspaces/:id (org key)", () => {
  it("renames a workspace (slug follows the name)", async () => {
    const res = await app.request("/v1/workspaces/ws-b", {
      method: "PATCH",
      headers: orgKeyHeaders,
      body: JSON.stringify({ name: "Renamed Team" }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: "ws-b",
      name: "Renamed Team",
      slug: "renamed-team",
    });
  });

  it("renames a workspace to a name another one holds (the slugs differ)", async () => {
    store.workspaces[0]!.slug = "renamed-team";

    const res = await app.request("/v1/workspaces/ws-b", {
      method: "PATCH",
      headers: orgKeyHeaders,
      body: JSON.stringify({ name: "Renamed Team" }),
    });

    expect(res.status).toBe(200);
    const renamed = (await res.json()) as { name: string; slug: string };
    expect(renamed.name).toBe("Renamed Team");
    expect(renamed.slug).toMatch(/^renamed-team-[a-z0-9]{6}$/);
  });

  it("deletes a workspace transactionally and flushes it before its row goes", async () => {
    const res = await app.request("/v1/workspaces/ws-b", {
      method: "DELETE",
      headers: orgKeyHeaders,
    });

    expect(res.status).toBe(204);
    expect(store.workspaces.map((p) => p.id)).toEqual(["ws-a"]);
    // One workspace flushed, the deleted one only, asked while its row was
    // still there: the gateway finds what to drop by reading that row.
    expect(store.flushes).toEqual([{ workspaceId: "ws-b", rowThere: true }]);
  });

  it("deleting a workspace turns off the hashed old keys tied to it, and keeps their rows", async () => {
    store.hashedKeys = [
      { legacyWorkspaceId: "ws-b", revokedAt: null },
      { legacyWorkspaceId: "ws-a", revokedAt: null },
    ];

    const res = await app.request("/v1/workspaces/ws-b", {
      method: "DELETE",
      headers: orgKeyHeaders,
    });

    expect(res.status).toBe(204);
    // Turned off, not deleted: both rows are still there.
    expect(store.hashedKeys).toHaveLength(2);
    expect(store.hashedKeys[0]!.revokedAt).toBeInstanceOf(Date);
    // The key of the workspace that stays is untouched.
    expect(store.hashedKeys[1]!.revokedAt).toBeNull();
  });

  it("refuses to delete the only workspace in the org", async () => {
    store.workspaces = [store.workspaces[0]!];

    const res = await app.request("/v1/workspaces/ws-a", {
      method: "DELETE",
      headers: orgKeyHeaders,
    });

    expect(res.status).toBe(400);
    expect(store.workspaces).toHaveLength(1);
  });

  it("404s a workspace outside the key's organization", async () => {
    store.workspaces.push({
      id: "ws-x",
      name: "Foreign",
      slug: "foreign",
      organizationId: "org-2",
      createdByUserId: "user-9",
      createdByUserEmail: "x@example.com",
      createdAt: new Date("2026-01-03"),
    });

    const res = await app.request("/v1/workspaces/ws-x", {
      method: "DELETE",
      headers: orgKeyHeaders,
    });

    expect(res.status).toBe(404);
  });
});

describe("workspace-scoped key confinement (manage routes)", () => {
  // The key is bound to ws-a; it must not reach sibling ws-b, even though its
  // user (user-1) could via a session or org key. Closes the blast-radius gap
  // where a leaked workspace key inherits the user's org-wide management authority.
  const wsKeyHeaders = {
    authorization: `Bearer ${WS_A_KEY}`,
    "content-type": "application/json",
  };

  it("404s a workspace key reaching for a sibling workspace", async () => {
    const res = await app.request("/v1/workspaces/ws-b", {
      method: "PATCH",
      headers: wsKeyHeaders,
      body: JSON.stringify({ name: "Hijacked" }),
    });

    expect(res.status).toBe(404);
    expect(store.workspaces.find((p) => p.id === "ws-b")?.name).not.toBe(
      "Hijacked",
    );
  });

  it("lets a workspace key manage its own workspace", async () => {
    const res = await app.request("/v1/workspaces/ws-a", {
      method: "PATCH",
      headers: wsKeyHeaders,
      body: JSON.stringify({ name: "Own Rename" }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      id: "ws-a",
      name: "Own Rename",
    });
  });

  it("404s a workspace key DELETE reaching for a sibling workspace", async () => {
    // Confinement fires before any role/ownership check, so DELETE is confined
    // to the key's own workspace exactly like PATCH — the sibling survives.
    const res = await app.request("/v1/workspaces/ws-b", {
      method: "DELETE",
      headers: wsKeyHeaders,
    });

    expect(res.status).toBe(404);
    expect(store.workspaces.some((p) => p.id === "ws-b")).toBe(true);
  });
});
