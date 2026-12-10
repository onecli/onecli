import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The client's landing addresses: a vault's and an org's are plain
 * paths (their pages ask `/v2` themselves). After sign-in with no
 * vault, the default org is picked from `/v2/me`, and a failed pick
 * answers `/org`, which picks the same default once it loads.
 */

const mocks = vi.hoisted(() => ({ resolveDefaultHome: vi.fn() }));
vi.mock("@/lib/dashboard/default-home", () => mocks);

const { orgLanding, vaultLanding } = await import("@/lib/dashboard/landing");
const { postAuthLanding } = await import("@/lib/auth/post-auth-landing");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveDefaultHome.mockResolvedValue("/o/org3");
});

describe("vaultLanding / orgLanding", () => {
  it("answer the page's own address", async () => {
    await expect(vaultLanding("ws1")).resolves.toBe("/v/ws1");
    await expect(vaultLanding("ws1", "org2")).resolves.toBe("/o/org2/v/ws1");
    await expect(orgLanding("org2")).resolves.toBe("/o/org2");
  });
});

describe("postAuthLanding", () => {
  it("lands on the session's vault, at its own address", async () => {
    await expect(
      postAuthLanding({ workspaceId: "ws1", organizationId: "org2" }),
    ).resolves.toBe("/o/org2/v/ws1");
    expect(mocks.resolveDefaultHome).not.toHaveBeenCalled();
  });

  it("takes the short link when the session names no organization", async () => {
    await expect(postAuthLanding({ workspaceId: "ws1" })).resolves.toBe(
      "/v/ws1",
    );
    expect(mocks.resolveDefaultHome).not.toHaveBeenCalled();
  });

  it("lands on the default org with no vault in the session", async () => {
    await expect(postAuthLanding({})).resolves.toBe("/o/org3");
  });

  it("sends an org-less account to org creation", async () => {
    mocks.resolveDefaultHome.mockResolvedValue(null);
    await expect(postAuthLanding({})).resolves.toBe("/create-org");
  });

  it("falls back to /org when the lookup fails", async () => {
    mocks.resolveDefaultHome.mockRejectedValue(new Error("deploy"));
    await expect(postAuthLanding({})).resolves.toBe("/org");
  });
});
