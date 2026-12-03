import { beforeEach, describe, expect, it, vi } from "vitest";
import { oldKeyToken } from "../testing/old-key";

// Who is shown the details of an organization's rules in the policy
// reflections. The routes ask the access check's own question, for the
// organization of the caller's credential. The services are mocked: what
// they do with the answer is their own suites'.

const ORG_KEY = oldKeyToken("54", "organization");

vi.hoisted(() => {
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
});

const state = vi.hoisted(() => ({
  role: "member",
  seen: [] as { route: string; viewerSeesOrgRules: boolean }[],
}));

vi.mock("@onecli/db", async () => {
  const { mockedOldKeys } = await import("../testing/old-key-mock");
  return {
    Prisma: {},
    db: {
      managingKey: mockedOldKeys([
        {
          key: ORG_KEY,
          userId: "user-1",
          organizationId: "org-1",
          workspaceId: null,
        },
      ]),
      user: { findUnique: async () => ({ email: "person@example.com" }) },
      organizationMember: {
        // The default access check: an active member.
        findFirst: async () => ({ userId: "user-1" }),
        // The stand-in check that reads the row.
        findUnique: async () => ({ role: state.role, status: "active" }),
      },
      workspace: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === "p1" ? { id: "p1", organizationId: "org-1" } : null,
        // The access check asks whether a vault is one person's own.
        findUnique: async () => ({ personalUserId: null }),
      },
    },
  };
});

const record =
  (route: string) =>
  async (_input: unknown, viewer: { viewerSeesOrgRules: boolean }) => {
    state.seen.push({ route, viewerSeesOrgRules: viewer.viewerSeesOrgRules });
    return {};
  };

vi.mock("../services/policy-reflect/effective-tools", () => ({
  effectiveAppPermissions: record("app-permissions"),
}));
vi.mock("../services/policy-reflect/effective-credentials", () => ({
  effectiveCredentials: record("credentials"),
}));
vi.mock("../services/policy-reflect/effective-agents", () => ({
  effectiveAgents: record("agents"),
}));

const { createApiApp } = await import("../app");
const { initAccessCheck, ownerOfOwnOrganization, roleOf } =
  await import("../providers/access-check");
const { membershipAccessCheck } =
  await import("../testing/membership-access-check");

const app = createApiApp({ getSession: async () => null });

const AUTH = {
  headers: { authorization: `Bearer ${ORG_KEY}`, "x-workspace-id": "p1" },
};

const readAll = async () => {
  const paths = [
    "/v1/policy/effective-app-permissions?provider=gmail",
    "/v1/agents/agent-1/effective-credentials",
    "/v1/connections/conn-1/effective-agents",
  ];
  for (const path of paths) {
    const res = await app.request(path, AUTH);
    expect(res.status, path).toBe(200);
  }
  return state.seen;
};

beforeEach(() => {
  state.role = "member";
  state.seen = [];
  // The default, installed by hand so the file runs the same in both lanes:
  // it is what a build with no check of its own answers with.
  initAccessCheck(ownerOfOwnOrganization);
});

describe("org-rule details in the policy reflections", () => {
  it("the default access check shows them to nobody, though it reads the caller as owner", async () => {
    await expect(roleOf("user-1", "org-1")).resolves.toBe("owner");
    expect(await readAll()).toEqual([
      { route: "app-permissions", viewerSeesOrgRules: false },
      { route: "credentials", viewerSeesOrgRules: false },
      { route: "agents", viewerSeesOrgRules: false },
    ]);
  });

  it("a check that reads roles shows them to an admin (the control)", async () => {
    initAccessCheck(membershipAccessCheck);
    state.role = "admin";
    expect(await readAll()).toEqual([
      { route: "app-permissions", viewerSeesOrgRules: true },
      { route: "credentials", viewerSeesOrgRules: true },
      { route: "agents", viewerSeesOrgRules: true },
    ]);
  });
});
