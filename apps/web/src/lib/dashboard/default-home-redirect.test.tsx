// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Me } from "@/lib/api/me";
import { V2ApiError } from "@/lib/api/v2-client";

/** The default org's home, picked in the browser from `/v2/me`. */

const state = vi.hoisted(() => ({
  replace: vi.fn(),
  me: {
    isPending: false,
    isFetching: false,
    refetch: vi.fn(),
    data: undefined as Me | undefined,
    error: null as Error | null,
  },
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace: state.replace }),
}));
vi.mock("@/hooks/use-me", () => ({ useMe: () => state.me }));

const { DefaultHomeRedirect } = await import("./default-home-redirect");

const withOrgs = (ids: string[]) => {
  state.me = {
    ...state.me,
    isPending: false,
    data: {
      user: { id: "u", email: "u@x", name: null, signsInWithEmail: false },
      organizations: ids.map((id) => ({
        id,
        name: id,
        slug: id,
        role: "member" as const,
        logoUrl: null,
      })),
      activeOrganizationId: null,
    },
  };
};

afterEach(() => {
  cleanup();
  state.replace.mockReset();
  document.cookie = "onecli-default-org=;path=/;max-age=0";
});

describe("DefaultHomeRedirect", () => {
  it("waits for /v2/me before going anywhere", () => {
    state.me = { ...state.me, isPending: true, data: undefined };
    render(<DefaultHomeRedirect noOrg="/create-org" />);
    expect(screen.getByRole("status")).toBeTruthy();
    expect(state.replace).not.toHaveBeenCalled();
  });

  it("goes to the cookie's org while it is still the person's", () => {
    withOrgs(["a", "b"]);
    document.cookie = "onecli-default-org=b;path=/";
    render(<DefaultHomeRedirect noOrg="/create-org" />);
    expect(state.replace).toHaveBeenCalledWith("/o/b");
  });

  it("ignores a cookie for an org not in /v2/me", () => {
    withOrgs(["a"]);
    document.cookie = "onecli-default-org=someone-elses;path=/";
    render(<DefaultHomeRedirect noOrg="/create-org" />);
    expect(state.replace).toHaveBeenCalledWith("/o/a");
  });

  it("sends a person with no org to noOrg", () => {
    withOrgs([]);
    render(<DefaultHomeRedirect noOrg="/create-org" />);
    expect(state.replace).toHaveBeenCalledWith("/create-org");
  });

  it("never sends a failed read to noOrg: it offers a retry", async () => {
    state.me = {
      ...state.me,
      isPending: false,
      data: undefined,
      error: new V2ApiError({
        status: 503,
        code: null,
        message: "unavailable",
        details: [],
        requestId: "req-123",
      }),
    };
    render(<DefaultHomeRedirect noOrg="/create-org" />);
    expect(state.replace).not.toHaveBeenCalled();
    expect(screen.getByText("Could not load your organizations")).toBeTruthy();
    expect(screen.getByText("req-123")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(state.me.refetch).toHaveBeenCalledTimes(1);
  });
});
