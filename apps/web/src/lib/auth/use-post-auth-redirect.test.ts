// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The post-auth sync. What is worth pinning: a step the page brings (a
 * purposed sign-up) picks the sync and owns the landing, and its sentence
 * replaces the spinner when it cannot finish. A hand-off parked by another
 * page (`@private/post-auth-handoff`, mocked here;
 * `private/post-auth-handoff.test.ts` pins its slots) picks the sync and
 * resumes after it. Everyone else lands on the first-run steps or their
 * workspace.
 */

const auth = {
  isAuthenticated: true,
  user: { id: "ba:u1", email: "invited@acme.test" },
  signOut: vi.fn(),
};

vi.mock("@/providers/auth-provider", () => ({
  useAuth: () => auth,
}));

const replace = vi.fn();
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
}));

const apiFetch = vi.fn();
vi.mock("@/lib/api-fetch", () => ({
  apiFetch: (...args: unknown[]) => apiFetch(...args),
}));

// The landing lookup: where the session's workspace opens (its first
// agent). `landing.test.ts` pins the lookup and its fallbacks.
const postAuthLanding = vi.fn();
vi.mock("@/lib/auth/post-auth-landing", () => ({
  postAuthLanding: (...args: unknown[]) => postAuthLanding(...args),
}));

// The parked hand-off: none unless a test parks one.
const clearHandoff = vi.fn();
const takeParkedHandoff = vi.fn();
vi.mock("@private/post-auth-handoff", () => ({
  takeParkedHandoff: (...args: unknown[]) => takeParkedHandoff(...args),
}));
const parkJoin = (target: string) =>
  takeParkedHandoff.mockReturnValue({
    sessionUrl: "/v1/auth/session?handoff=join",
    target,
    clear: clearHandoff,
  });

import { usePostAuthRedirect } from "./use-post-auth-redirect";

const response = (ok: boolean, status: number, body: unknown) =>
  ({ ok, status, json: async () => body }) as Response;

// `window.location.assign` is a full navigation the hook reaches for when
// the page below must re-render for a NEW membership or session; jsdom's own
// implementation only logs "not implemented", so swap the object for a spy.
const assign = vi.fn();
const realLocation = window.location;

beforeEach(() => {
  apiFetch.mockReset();
  replace.mockReset();
  postAuthLanding
    .mockReset()
    .mockImplementation(
      async (ws?: string) => `/w/${ws}/agents/first/connections`,
    );
  assign.mockReset();
  clearHandoff.mockReset();
  takeParkedHandoff.mockReset().mockReturnValue(null);
  localStorage.clear();
  Object.defineProperty(window, "location", {
    value: { ...realLocation, assign },
    writable: true,
    configurable: true,
  });
});

afterEach(() => {
  Object.defineProperty(window, "location", {
    value: realLocation,
    writable: true,
    configurable: true,
  });
  vi.restoreAllMocks();
});

describe("usePostAuthRedirect: a step from the page", () => {
  it("runs the step's sync, then hands over to its afterSync", async () => {
    const afterSync = vi.fn(async () => null);
    apiFetch.mockResolvedValue(response(true, 200, { workspaceId: "ws-1" }));

    renderHook(() =>
      usePostAuthRedirect({ sessionUrl: "/v1/auth/session?step=1", afterSync }),
    );

    await waitFor(() => expect(afterSync).toHaveBeenCalledTimes(1));
    expect(apiFetch.mock.calls).toEqual([["/v1/auth/session?step=1"]]);
    // The step owns the landing: the plain one does not run.
    expect(replace).not.toHaveBeenCalled();
    expect(postAuthLanding).not.toHaveBeenCalled();
  });

  it("shows the step's sentence when it cannot finish", async () => {
    apiFetch.mockResolvedValue(response(true, 200, {}));

    const { result } = renderHook(() =>
      usePostAuthRedirect({
        sessionUrl: "/v1/auth/session?step=1",
        afterSync: async () => "It did not go through.",
      }),
    );

    await waitFor(() => {
      expect(result.current).toBe("It did not go through.");
    });
  });

  it("does not run the step when the sync fails", async () => {
    const afterSync = vi.fn(async () => null);
    apiFetch.mockResolvedValue(response(false, 500, {}));

    const { result } = renderHook(() =>
      usePostAuthRedirect({ sessionUrl: "/v1/auth/session?step=1", afterSync }),
    );

    await waitFor(() => expect(result.current).toMatch(/did not finish/i));
    expect(afterSync).not.toHaveBeenCalled();
  });
});

describe("usePostAuthRedirect: a parked hand-off", () => {
  it("runs the hand-off's sync, resumes it, and clears it once", async () => {
    parkJoin("/join?token=tok-parked");
    apiFetch.mockResolvedValue(response(true, 200, { workspaceId: "ws-1" }));

    renderHook(() => usePostAuthRedirect());

    await waitFor(() => {
      expect(assign).toHaveBeenCalledWith("/join?token=tok-parked");
    });
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(apiFetch).toHaveBeenCalledWith("/v1/auth/session?handoff=join");
    expect(clearHandoff).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
    expect(apiFetch).not.toHaveBeenCalledWith(
      "/v2/invites/accept",
      expect.anything(),
    );
  });

  it("keeps the hand-off when the sync fails, so it survives a retry", async () => {
    parkJoin("/join?token=tok-parked");
    apiFetch.mockResolvedValue(response(false, 500, {}));

    const { result } = renderHook(() => usePostAuthRedirect());

    await waitFor(() => {
      expect(result.current).toMatch(/did not finish/i);
    });
    expect(assign).not.toHaveBeenCalled();
    expect(clearHandoff).not.toHaveBeenCalled();
  });

  it("tells the hand-off when the page brought its own step", async () => {
    apiFetch.mockResolvedValue(response(true, 200, {}));

    renderHook(() =>
      usePostAuthRedirect({
        sessionUrl: "/v1/auth/session?step=1",
        afterSync: async () => null,
      }),
    );

    await waitFor(() => {
      expect(takeParkedHandoff).toHaveBeenCalledWith({ ownJoin: true });
    });
  });

  it("a plain sign-in with nothing parked lands straight on the workspace's first agent", async () => {
    apiFetch.mockResolvedValue(response(true, 200, { workspaceId: "ws-1" }));

    renderHook(() => usePostAuthRedirect());

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith("/w/ws-1/agents/first/connections");
    });
    expect(takeParkedHandoff).toHaveBeenCalledWith({ ownJoin: false });
    expect(postAuthLanding).toHaveBeenCalledWith("ws-1");
    expect(apiFetch).toHaveBeenCalledWith("/v1/auth/session");
    expect(assign).not.toHaveBeenCalled();
  });
});

describe("usePostAuthRedirect: a brand-new account", () => {
  it("starts on the first-run steps of the vault the session just made", async () => {
    apiFetch.mockResolvedValue(
      response(true, 200, {
        workspaceId: "ws-1",
        organizationId: "org-1",
        madeOwnOrganization: true,
      }),
    );

    renderHook(() => usePostAuthRedirect());

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith("/o/org-1/onboarding?vault=ws-1");
    });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(postAuthLanding).not.toHaveBeenCalled();
    expect(apiFetch).toHaveBeenCalledWith("/v1/auth/session");
  });

  it("lands where it always did when the session did not make the organization", async () => {
    apiFetch.mockResolvedValue(
      response(true, 200, {
        workspaceId: "ws-1",
        organizationId: "org-1",
        madeOwnOrganization: false,
      }),
    );

    renderHook(() => usePostAuthRedirect());

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith("/w/ws-1/agents/first/connections");
    });
    expect(replace).toHaveBeenCalledTimes(1);
  });

  it("a parked hand-off still wins over the first-run steps", async () => {
    parkJoin("/join?token=tok-1");
    apiFetch.mockResolvedValue(
      response(true, 200, {
        workspaceId: "ws-1",
        organizationId: "org-1",
        madeOwnOrganization: true,
      }),
    );

    renderHook(() => usePostAuthRedirect());

    await waitFor(() => {
      expect(assign).toHaveBeenCalledWith("/join?token=tok-1");
    });
    expect(replace).not.toHaveBeenCalled();
  });
});

describe("usePostAuthRedirect: a page that sent the person to sign in", () => {
  it("returns to the parked page once, after the sync, and clears the slot", async () => {
    localStorage.setItem("postAuthCallbackUrl", "/connect-agent");
    apiFetch.mockResolvedValue(response(true, 200, { workspaceId: "ws-1" }));

    renderHook(() => usePostAuthRedirect());

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith("/connect-agent");
    });
    expect(replace).toHaveBeenCalledTimes(1);
    // The plain sync, so a new person still gets their organization.
    expect(apiFetch.mock.calls).toEqual([["/v1/auth/session"]]);
    expect(localStorage.getItem("postAuthCallbackUrl")).toBeNull();
  });

  it.each([
    ["a protocol-relative host", "//evil.example"],
    ["a backslash host", "/\\evil.example"],
    ["another origin", "https://evil.example"],
    ["a script", "javascript:alert(1)"],
    ["a page with a query", "/connect-agent?code=KTRM-DQWX"],
    ["a page that is not a return page", "/w/ws-1/agents"],
  ])("ignores %s and clears it", async (_what, parked) => {
    localStorage.setItem("postAuthCallbackUrl", parked);
    apiFetch.mockResolvedValue(response(true, 200, { workspaceId: "ws-1" }));

    renderHook(() => usePostAuthRedirect());

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith("/w/ws-1/agents/first/connections");
    });
    expect(replace).toHaveBeenCalledTimes(1);
    expect(assign).not.toHaveBeenCalled();
    expect(localStorage.getItem("postAuthCallbackUrl")).toBeNull();
  });
});
