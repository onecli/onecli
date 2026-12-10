import { beforeEach, describe, expect, it, vi } from "vitest";

// Branch-level test of the 403-vs-404 management policy with the reads
// mocked, so each arm is exercised deterministically. The whole walk of
// real callers, and that `canManage` on the Vault answer equals what the
// write does, is the vault-can-manage suite's.

vi.mock("./authorization-service", () => ({
  vaultInActiveOrg: vi.fn(),
  canAccessWorkspace: vi.fn(),
}));
vi.mock("../providers/access-check", () => ({
  roleOf: vi.fn(),
  vaultsManagedBy: vi.fn(),
}));

import {
  manageableVaults,
  requireWorkspaceManagement,
} from "./workspace-management-guard";
import { canAccessWorkspace, vaultInActiveOrg } from "./authorization-service";
import { roleOf, vaultsManagedBy } from "../providers/access-check";
import type { AuthContext } from "../providers";

const mockVault = vi.mocked(vaultInActiveOrg);
const mockAccess = vi.mocked(canAccessWorkspace);
const mockRole = vi.mocked(roleOf);
const mockManaged = vi.mocked(vaultsManagedBy);

const ctx = (over: Partial<AuthContext> = {}): AuthContext => ({
  userId: "user-1",
  userEmail: "u@a.com",
  organizationId: "org-1",
  ...over,
});

const inOrg = (id: string) => ({ id, organizationId: "org-1" });

beforeEach(() => {
  mockVault.mockReset();
  mockAccess.mockReset();
  mockRole.mockReset();
  mockManaged.mockReset();
  mockVault.mockImplementation(async (_userId, id) => inOrg(id));
  mockRole.mockResolvedValue("member");
  mockManaged.mockResolvedValue(new Set());
});

describe("requireWorkspaceManagement", () => {
  it("404s a workspace-scoped key reaching outside its own workspace, before any DB check", async () => {
    await expect(
      requireWorkspaceManagement(
        ctx({ scope: "workspace", workspaceId: "proj-a" }),
        "proj-b",
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Confinement short-circuits: nothing is read.
    expect(mockVault).not.toHaveBeenCalled();
    expect(mockManaged).not.toHaveBeenCalled();
    expect(mockAccess).not.toHaveBeenCalled();
  });

  it("allows a manager (creator or admin) and never consults access", async () => {
    mockManaged.mockResolvedValue(new Set(["proj-a"]));
    await expect(
      requireWorkspaceManagement(ctx({ scope: "session" }), "proj-a"),
    ).resolves.toBeUndefined();
    expect(mockAccess).not.toHaveBeenCalled();
  });

  it("403s a shared-in member who can access but not manage (the rename-bug fix)", async () => {
    mockAccess.mockResolvedValue(true);
    await expect(
      requireWorkspaceManagement(ctx({ scope: "session" }), "proj-a"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("404s a stranger with neither manage nor access, with no existence leak", async () => {
    mockAccess.mockResolvedValue(false);
    await expect(
      requireWorkspaceManagement(ctx({ scope: "session" }), "proj-a"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("404s a vault outside the person's active organizations, before the access check is asked", async () => {
    mockVault.mockResolvedValue(null);
    mockManaged.mockResolvedValue(new Set(["proj-a"]));
    await expect(
      requireWorkspaceManagement(ctx({ scope: "session" }), "proj-a"),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(mockManaged).not.toHaveBeenCalled();
    expect(mockAccess).not.toHaveBeenCalled();
  });

  it("never confines an org key (scope!=='workspace'), gating only on management", async () => {
    mockManaged.mockResolvedValue(new Set(["proj-b"]));
    await expect(
      requireWorkspaceManagement(
        ctx({ scope: "organization", workspaceId: undefined }),
        "proj-b",
      ),
    ).resolves.toBeUndefined();
    expect(mockManaged).toHaveBeenCalledWith("user-1", "member", ["proj-b"]);
  });

  it("lets a workspace key manage its OWN workspace (passes confinement, then gates)", async () => {
    mockManaged.mockResolvedValue(new Set(["proj-a"]));
    await expect(
      requireWorkspaceManagement(
        ctx({ scope: "workspace", workspaceId: "proj-a" }),
        "proj-a",
      ),
    ).resolves.toBeUndefined();
    expect(mockManaged).toHaveBeenCalledWith("user-1", "member", ["proj-a"]);
  });

  it("403s a key that does not hold manage, whatever its person manages", async () => {
    mockManaged.mockResolvedValue(new Set(["proj-a"]));
    mockAccess.mockResolvedValue(true);
    await expect(
      requireWorkspaceManagement(ctx({ permissions: ["approve"] }), "proj-a"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("manageableVaults", () => {
  it("answers a whole list with one read of the standing and one of the check", async () => {
    mockManaged.mockResolvedValue(new Set(["a", "c"]));
    const managed = await manageableVaults(ctx(), ["a", "b", "c"].map(inOrg));
    expect([...managed].sort()).toEqual(["a", "c"]);
    expect(mockRole).toHaveBeenCalledTimes(1);
    expect(mockManaged).toHaveBeenCalledTimes(1);
    expect(mockManaged).toHaveBeenCalledWith("user-1", "member", [
      "a",
      "b",
      "c",
    ]);
  });

  it("manages none with a key that does not hold manage", async () => {
    mockManaged.mockResolvedValue(new Set(["a"]));
    for (const permissions of [["approve"], []] as const) {
      const managed = await manageableVaults(ctx({ permissions }), [
        inOrg("a"),
      ]);
      expect(managed.size).toBe(0);
    }
    expect(mockManaged).not.toHaveBeenCalled();
  });

  it("asks only about its own vault for a key made for one", async () => {
    mockManaged.mockImplementation(async (_u, _r, ids) => new Set(ids));
    const managed = await manageableVaults(
      ctx({ scope: "workspace", workspaceId: "b", permissions: ["manage"] }),
      ["a", "b"].map(inOrg),
    );
    expect([...managed]).toEqual(["b"]);
    expect(mockManaged).toHaveBeenCalledWith("user-1", "member", ["b"]);
  });

  it("manages none with no standing, whatever the check would answer", async () => {
    mockRole.mockResolvedValue(null);
    mockManaged.mockImplementation(async (_u, _r, ids) => new Set(ids));
    expect((await manageableVaults(ctx(), [inOrg("a")])).size).toBe(0);
    expect(mockManaged).not.toHaveBeenCalled();
  });

  it("asks nothing for an empty list", async () => {
    expect((await manageableVaults(ctx(), [])).size).toBe(0);
    expect(mockRole).not.toHaveBeenCalled();
  });
});
