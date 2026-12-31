// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/api/me";

const state = vi.hoisted(() => ({ getMe: vi.fn(), push: vi.fn() }));
vi.mock("@/lib/api/me", () => ({ get: () => state.getMe() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: state.push }) }));

const { useOrgExit } = await import("./use-org-exit");

const org = (id: string): Me["organizations"][number] => ({
  id,
  name: id,
  slug: id,
  role: "member",
  logoUrl: null,
});

const meIn = (...ids: string[]): Me => ({
  user: {
    id: "u1",
    email: "sam@example.com",
    name: "Sam",
    signsInWithEmail: false,
  },
  organizations: ids.map(org),
  activeOrganizationId: ids[0] ?? null,
});

/** The exit, over a cache that already holds `/v2/me` with `left` in it. */
const exitFrom = (left: string) => {
  const client = new QueryClient();
  client.setQueryData(["me"], meIn(left, "o2"));
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useOrgExit(), { wrapper });
  return { client, exit: () => result.current(left) };
};

afterEach(() => {
  state.getMe.mockReset();
  state.push.mockReset();
  document.cookie = "onecli-default-org=;path=/;max-age=0";
});

describe("moving off an organization the person left or deleted", () => {
  it("goes to the cookie's organization while it is still theirs", async () => {
    document.cookie = "onecli-default-org=o3;path=/";
    state.getMe.mockResolvedValue(meIn("o2", "o3"));
    await exitFrom("o1").exit();
    expect(state.push).toHaveBeenCalledWith("/o/o3");
    expect(document.cookie).toContain("onecli-default-org=o3");
  });

  it("goes to the oldest one when the cookie names the one left", async () => {
    document.cookie = "onecli-default-org=o1;path=/";
    state.getMe.mockResolvedValue(meIn("o2", "o3"));
    await exitFrom("o1").exit();
    expect(state.push).toHaveBeenCalledWith("/o/o2");
    expect(document.cookie).toContain("onecli-default-org=o2");
  });

  it("goes to make one when it was the last, and clears the cookie", async () => {
    document.cookie = "onecli-default-org=o1;path=/";
    state.getMe.mockResolvedValue(meIn());
    await exitFrom("o1").exit();
    expect(state.push).toHaveBeenCalledWith("/create-org");
    expect(document.cookie).not.toContain("onecli-default-org=o1");
  });

  it("leaves the pick to the home page when /v2/me cannot be read", async () => {
    state.getMe.mockRejectedValue(new Error("down"));
    await exitFrom("o1").exit();
    expect(state.push).toHaveBeenCalledWith("/");
  });

  // Replaced, `/v2/me` would drop the organization at once, and the page
  // being left would redraw as "not found" before the next one shows.
  it("marks /v2/me stale without replacing or reading it again", async () => {
    state.getMe.mockResolvedValue(meIn("o2"));
    const { client, exit } = exitFrom("o1");
    await exit();
    const me = client.getQueryState<Me>(["me"]);
    expect(me?.isInvalidated).toBe(true);
    expect(me?.data?.organizations.map((o) => o.id)).toEqual(["o1", "o2"]);
    expect(state.getMe).toHaveBeenCalledOnce();
  });
});
