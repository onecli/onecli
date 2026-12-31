import { beforeEach, describe, expect, it, vi } from "vitest";

// The order of the questions, with every answer under the test's control.
// The real rule over a real database is in
// `private/services/default-workspace.pg.test.ts`.
const state = vi.hoisted(() => ({
  created: null as { id: string; organizationId: string } | null,
  /** The first organization the person is an active member of. */
  firstOrganization: null as string | null,
  role: null as string | null,
  oldestVisible: null as { id: string; organizationId: string } | null,
  usable: new Set<string>(),
  workspaceReads: [] as unknown[],
  checks: [] as string[],
}));

vi.mock("@onecli/db", () => ({
  db: {
    workspace: {
      findFirst: async (args: unknown) => {
        state.workspaceReads.push(args);
        return state.oldestVisible;
      },
    },
  },
}));
vi.mock("./organization-service", () => ({
  findUserDefaultWorkspace: async () => state.created,
  findUserFirstOrganizationId: async () => state.firstOrganization,
}));
vi.mock("./authorization-service", () => ({
  visibleWorkspacesWhere: (
    userId: string,
    organizationId: string,
    role: string,
  ) => ({ visibleTo: userId, organizationId, role }),
}));
vi.mock("../providers/access-check", () => ({
  roleOf: async () => state.role,
  canUseVault: async (_userId: string, ref: { id: string }) => {
    state.checks.push(ref.id);
    return state.usable.has(ref.id);
  },
}));

import {
  defaultWorkspaceForSignIn,
  findUsableDefaultWorkspace,
} from "./default-workspace";

const OWN = { id: "ws-own", organizationId: "org-1" };
const OTHER = { id: "ws-other", organizationId: "org-1" };

beforeEach(() => {
  state.created = null;
  state.firstOrganization = null;
  state.role = null;
  state.oldestVisible = null;
  state.usable = new Set();
  state.workspaceReads = [];
  state.checks = [];
});

describe("findUsableDefaultWorkspace", () => {
  it("distinguishes a shared vault from a person's own at sign-in", async () => {
    state.firstOrganization = "org-1";
    state.role = "member";
    state.oldestVisible = OTHER;
    state.usable.add(OTHER.id);
    expect(await defaultWorkspaceForSignIn("u1")).toEqual({
      workspace: OTHER,
      own: false,
    });
    state.created = OWN;
    state.usable.add(OWN.id);
    expect(await defaultWorkspaceForSignIn("u1")).toEqual({
      workspace: OWN,
      own: true,
    });
    expect(state.checks).toEqual([OTHER.id, OWN.id]);
  });

  it("answers the workspace the person created when they can use it, and looks no further", async () => {
    state.created = OWN;
    state.usable.add(OWN.id);
    expect(await findUsableDefaultWorkspace("u1")).toEqual(OWN);
    expect(state.checks).toEqual([OWN.id]);
    expect(state.workspaceReads).toEqual([]);
  });

  it("answers none for a person in no organization, and looks no further", async () => {
    state.role = "member";
    state.oldestVisible = OTHER;
    state.usable.add(OTHER.id);
    expect(await findUsableDefaultWorkspace("u1")).toBeNull();
    expect(state.checks).toEqual([]);
    expect(state.workspaceReads).toEqual([]);
  });

  it("a person who joined and created no workspace starts on the oldest one shared with them", async () => {
    state.firstOrganization = "org-1";
    state.role = "member";
    state.oldestVisible = OTHER;
    state.usable.add(OTHER.id);
    expect(await findUsableDefaultWorkspace("u1")).toEqual(OTHER);
    expect(state.checks).toEqual([OTHER.id]);
    expect(state.workspaceReads).toEqual([
      {
        where: { visibleTo: "u1", organizationId: "org-1", role: "member" },
        select: { id: true, organizationId: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    ]);
  });

  it("a person who joined and has nothing shared with them gets none", async () => {
    state.firstOrganization = "org-1";
    state.role = "member";
    expect(await findUsableDefaultWorkspace("u1")).toBeNull();
    expect(state.checks).toEqual([]);
  });

  it("falls back to the oldest workspace the person can use, read through the visible-workspaces filter", async () => {
    state.created = OWN;
    state.role = "member";
    state.oldestVisible = OTHER;
    state.usable.add(OTHER.id);
    expect(await findUsableDefaultWorkspace("u1")).toEqual(OTHER);
    expect(state.checks).toEqual([OWN.id, OTHER.id]);
    expect(state.workspaceReads).toEqual([
      {
        where: { visibleTo: "u1", organizationId: "org-1", role: "member" },
        select: { id: true, organizationId: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    ]);
  });

  it("answers none when the access check refuses the workspace the filter found", async () => {
    state.created = OWN;
    state.role = "member";
    state.oldestVisible = OTHER;
    expect(await findUsableDefaultWorkspace("u1")).toBeNull();
    expect(state.checks).toEqual([OWN.id, OTHER.id]);
  });

  it("answers none, and reads no workspace, for a person who is no longer an active member", async () => {
    state.created = OWN;
    state.role = null;
    state.oldestVisible = OTHER;
    state.usable.add(OTHER.id);
    expect(await findUsableDefaultWorkspace("u1")).toBeNull();
    expect(state.workspaceReads).toEqual([]);
  });

  it("answers none when the person can use no workspace", async () => {
    state.created = OWN;
    state.role = "member";
    expect(await findUsableDefaultWorkspace("u1")).toBeNull();
  });
});
