import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The client's landing addresses: a workspace's and an org's are plain
 * paths (their pages ask `/v2` themselves). After sign-in with no
 * workspace, the default org is picked from `/v2/me`, and a failed pick
 * answers `/org`, which picks the same default once it loads.
 */

const mocks = vi.hoisted(() => ({ resolveDefaultHome: vi.fn() }));
vi.mock("@/lib/dashboard/default-home", () => mocks);

const { orgLanding, workspaceLanding } =
  await import("@/lib/dashboard/landing");
const { postAuthLanding } = await import("@/lib/auth/post-auth-landing");

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolveDefaultHome.mockResolvedValue("/o/org3");
});

describe("workspaceLanding / orgLanding", () => {
  it("answer the page's own address", async () => {
    await expect(workspaceLanding("ws1")).resolves.toBe("/w/ws1");
    await expect(orgLanding("org2")).resolves.toBe("/o/org2");
  });
});

describe("postAuthLanding", () => {
  it("lands on the session's workspace", async () => {
    await expect(postAuthLanding("ws1")).resolves.toBe("/w/ws1");
    expect(mocks.resolveDefaultHome).not.toHaveBeenCalled();
  });

  it("lands on the default org with no workspace in the session", async () => {
    await expect(postAuthLanding(undefined)).resolves.toBe("/o/org3");
  });

  it("sends an org-less account to org creation", async () => {
    mocks.resolveDefaultHome.mockResolvedValue(null);
    await expect(postAuthLanding(undefined)).resolves.toBe("/create-org");
  });

  it("falls back to /org when the lookup fails", async () => {
    mocks.resolveDefaultHome.mockRejectedValue(new Error("deploy"));
    await expect(postAuthLanding(undefined)).resolves.toBe("/org");
  });
});
