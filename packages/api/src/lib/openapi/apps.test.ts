import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../../types";
import type { OrgAppConfigProvider } from "../../providers/types";

// `GET /v2/apps`, with the database stubbed: who may call it, what an app
// row holds, and when an app says it needs setup. That the organization's
// own OAuth apps are read for the caller's organization only is proven on
// PostgreSQL in vault-reads.pg.test.ts.

vi.hoisted(() => {
  process.env.SECRET_ENCRYPTION_KEY = "apps-unit-secret";
  process.env.OAUTH_STATE_SECRET = "apps-unit-secret";
});

const ORG = "org-1";
const SESSION = "Bearer a-session";
const PLANTED = "PLANTED-client-secret-7f3a-do-not-leak";

vi.mock("@onecli/db", () => ({
  Prisma: {},
  db: {
    apiKey: { findUnique: async () => null },
    user: {
      findUnique: async () => ({ id: "user-1", email: "a@example.test" }),
    },
    organizationMember: {
      findFirst: async () => ({ organizationId: "org-1", userId: "user-1" }),
    },
    workspace: { findFirst: async () => null, findUnique: async () => null },
    auditLog: { create: async () => ({}) },
  },
}));

interface AppRow {
  id: string;
  name: string;
  description: string;
  icon: string;
  darkIcon: string | null;
  connection: string;
  database: boolean;
  setup: string;
  available: boolean;
}

let app: Hono<ApiEnv>;
let initOrgAppConfig: (provider: OrgAppConfigProvider | null) => void;

/** The organization's own OAuth apps, as the seam answers: asked-for
 *  organization recorded, so a test can see whose was read. */
const asked: string[] = [];
const organizationApps = (
  ids: string[],
  onlyFor = ORG,
): OrgAppConfigProvider => ({
  resolveCredentials: async () => null,
  getEnabledConfig: async () => null,
  listEnabledConfigs: async (organizationId) => {
    asked.push(organizationId);
    return organizationId === onlyFor
      ? Object.fromEntries(ids.map((id) => [id, { hasCredentials: true }]))
      : {};
  },
});

// The server's own OAuth apps are settings. A test that needs one unset
// says so, so it holds whatever the machine running it has set.
const SERVER_SETTINGS = [
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
];
const noServerApps = () => {
  for (const name of SERVER_SETTINGS) vi.stubEnv(name, "");
};

beforeAll(async () => {
  const { createApiApp } = await import("../../app");
  const { initSessionEnforcer } =
    await import("../../providers/session-enforcer");
  ({ initOrgAppConfig } = await import("../../providers/org-app-config"));
  // The hosted edition refuses to answer with no access check installed.
  // A plain member is the least standing the list asks for.
  const { initAccessCheck } = await import("../../providers/access-check");
  const { fixedAccessCheck } = await import("../../testing/fixed-access-check");
  initAccessCheck(fixedAccessCheck("member"));
  initSessionEnforcer(async () => null);
  app = createApiApp({
    getSession: async (request) =>
      request.headers.get("authorization") === SESSION
        ? { id: "ext-1", email: "a@example.test" }
        : null,
  });
}, 30_000);

beforeEach(() => {
  noServerApps();
  // The hosted boot installs the database-backed seam, and null falls back
  // to it. Here the database is stubbed, so each test starts with an
  // organization that has no OAuth app of its own, and sets its own.
  initOrgAppConfig(organizationApps([]));
  asked.length = 0;
});

afterEach(() => {
  vi.unstubAllEnvs();
  initOrgAppConfig(null);
  asked.length = 0;
});

const list = (headers: Record<string, string>) =>
  app.request("/v2/apps", { headers });

const apps = async (): Promise<Map<string, AppRow>> => {
  const res = await list({ authorization: SESSION, "x-organization-id": ORG });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: AppRow[]; nextCursor: null };
  expect(body.nextCursor).toBeNull();
  return new Map(body.data.map((row) => [row.id, row]));
};

describe("GET /v2/apps", () => {
  it("is refused without a session", async () => {
    const res = await list({ "x-organization-id": ORG });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("unauthenticated");
  });

  it("lists every app once, by name, each with the fields the picker shows", async () => {
    const { getApps } = await import("../../apps/registry");
    const res = await list({
      authorization: SESSION,
      "x-organization-id": ORG,
    });
    const body = (await res.json()) as { data: AppRow[] };
    const ids = body.data.map((row) => row.id);
    expect(ids.length).toBeGreaterThan(50);
    expect([...ids].sort()).toEqual(
      getApps()
        .map((a) => a.id)
        .sort(),
    );
    expect(new Set(ids).size).toBe(ids.length);
    const names = body.data.map((row) => row.name);
    expect(names).toEqual([...names].sort((a, b) => a.localeCompare(b, "en")));
    for (const row of body.data) {
      expect(Object.keys(row).sort()).toEqual([
        "available",
        "connection",
        "darkIcon",
        "database",
        "description",
        "icon",
        "id",
        "name",
        "setup",
      ]);
      // No vault named: every app is available.
      expect(row.available).toBe(true);
      // A path on the dashboard's own site: never another site's address.
      expect(row.icon).toMatch(/^\/icons\/[a-z0-9-]+\.(svg|png)$/);
      if (row.darkIcon !== null)
        expect(row.darkIcon).toMatch(/^\/icons\/[a-z0-9-]+\.(svg|png)$/);
      expect(row.description.length).toBeGreaterThan(0);
    }
  });

  it("says how each app connects, and marks the database", async () => {
    const rows = await apps();
    expect(rows.get("github")).toMatchObject({
      name: "GitHub",
      connection: "oauth",
      database: false,
    });
    expect(rows.get("granola")).toMatchObject({
      connection: "api_key",
      database: false,
    });
    expect(rows.get("postgres")).toMatchObject({
      connection: "api_key",
      database: true,
    });
    expect(
      [...rows.values()].filter((row) => row.database).map((row) => row.id),
    ).toEqual(["postgres"]);
  });

  it("an app that takes a pasted key never needs setup", async () => {
    const rows = await apps();
    for (const row of rows.values()) {
      if (row.connection !== "oauth") expect(row.setup).toBe("ready");
    }
  });

  it("an OAuth app needs setup when neither the server nor the organization has an OAuth app for it", async () => {
    const rows = await apps();
    expect(rows.get("github")?.setup).toBe("needs_setup");
    expect(rows.get("gmail")?.setup).toBe("needs_setup");
    // An app the server can never have its own OAuth app for.
    expect(rows.get("gitlab")?.setup).toBe("needs_setup");
  });

  it("is ready when the server has its own OAuth app: every setting, not some", async () => {
    vi.stubEnv("GITHUB_CLIENT_ID", "an-id");
    expect((await apps()).get("github")?.setup).toBe("needs_setup");
    vi.stubEnv("GITHUB_CLIENT_SECRET", PLANTED);
    const rows = await apps();
    expect(rows.get("github")?.setup).toBe("ready");
    // One app's settings do not make another ready.
    expect(rows.get("gmail")?.setup).toBe("needs_setup");
    expect(rows.get("gitlab")?.setup).toBe("needs_setup");
  });

  it("is ready when the organization has its own OAuth app, and only for that app", async () => {
    initOrgAppConfig(organizationApps(["gitlab"]));
    const rows = await apps();
    expect(rows.get("gitlab")?.setup).toBe("ready");
    expect(rows.get("github")?.setup).toBe("needs_setup");
    // Asked once, for the caller's organization.
    expect(asked).toEqual([ORG]);
  });

  it("does not take another organization's OAuth app as its own", async () => {
    initOrgAppConfig(organizationApps(["gitlab"], "org-2"));
    expect((await apps()).get("gitlab")?.setup).toBe("needs_setup");
    expect(asked).toEqual([ORG]);
  });

  it("never carries a setting's value, a client id or a setting's name", async () => {
    vi.stubEnv("GITHUB_CLIENT_ID", "an-id-0123456789");
    vi.stubEnv("GITHUB_CLIENT_SECRET", PLANTED);
    vi.stubEnv("GOOGLE_CLIENT_ID", "a-google-id-0123456789");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", PLANTED);
    initOrgAppConfig(organizationApps(["gitlab"]));
    const res = await list({
      authorization: SESSION,
      "x-organization-id": ORG,
    });
    const text = await res.text();
    expect(text).not.toContain(PLANTED);
    expect(text).not.toContain("an-id-0123456789");
    expect(text).not.toContain("a-google-id-0123456789");
    expect(text).not.toContain("GITHUB_CLIENT");
    expect(text).not.toContain("GOOGLE_CLIENT");
    expect(text).not.toContain("clientSecret");
    expect(text).not.toContain("hasCredentials");
  });
});
