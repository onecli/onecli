// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

/**
 * The dashboard layout, once signed in, on an old address that only
 * forwards: the landing skeleton stays up, with the page (which renders
 * nothing while its redirect lands) in its panel, so an error would still
 * show. Never the old page's scope around an empty panel, which on cloud
 * sat on screen for seconds while sign-in resolved. Any other URL gets the
 * real shell.
 */

const state = vi.hoisted(() => {
  const session: Record<string, unknown> = { workspaceId: "ws1", hasOrg: true };
  return { pathname: "/", session };
});

vi.mock("next/navigation", () => ({
  usePathname: () => state.pathname,
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/providers/auth-provider", () => ({
  useAuth: () => ({
    isAuthenticated: true,
    isLoading: false,
    signOut: vi.fn(),
  }),
}));
vi.mock("@/lib/api-fetch", () => ({
  apiFetch: async () =>
    new Response(JSON.stringify(state.session), { status: 200 }),
}));
vi.mock("@/lib/dashboard/screens-shell/screens-shell", () => ({
  ScreensShell: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="screens-shell">{children}</div>
  ),
}));

const { default: DashboardLayout } = await import("./layout");

afterEach(() => {
  cleanup();
  state.session = { workspaceId: "ws1", hasOrg: true };
});

const open = async (pathname: string) => {
  state.pathname = pathname;
  const utils = render(
    <DashboardLayout>
      <p data-testid="page">page</p>
    </DashboardLayout>,
  );
  // The session check resolves on a microtask; let it.
  await act(async () => {});
  return utils.container;
};

describe("DashboardLayout", () => {
  it("keeps the landing skeleton up on an old address, the page in its panel", async () => {
    for (const path of [
      "/org",
      "/w/ws1",
      "/w/ws1/connections/llms",
      "/w/ws1/agents/ag1/connections",
    ]) {
      const page = await open(path);
      expect(screen.queryByTestId("screens-shell"), path).toBeNull();
      const skeleton = page.querySelector("[aria-busy]");
      expect(skeleton, path).not.toBeNull();
      expect(page.querySelector("[data-pending-landing]"), path).not.toBeNull();
      expect(skeleton?.contains(screen.getByTestId("page")), path).toBe(true);
      cleanup();
    }
  });

  // The old shell is gone: every page that renders draws the new one.
  it("draws the new shell on any other page that renders", async () => {
    for (const path of ["/org/o1/unknown", "/design"]) {
      const page = await open(path);
      expect(
        screen
          .getByTestId("screens-shell")
          .contains(screen.getByTestId("page")),
        path,
      ).toBe(true);
      expect(page.querySelector("[aria-busy]"), path).toBeNull();
      cleanup();
    }
  });

  // The 3.0 screens draw the new shell, like every page that renders.
  it("draws the new shell around every 3.0 screen", async () => {
    for (const path of ["/o/o1", "/o/o1/vaults", "/o/o1/v/v1", "/o/o1/a/a1"]) {
      const page = await open(path);
      expect(
        screen
          .getByTestId("screens-shell")
          .contains(screen.getByTestId("page")),
        path,
      ).toBe(true);
      expect(page.querySelector("[aria-busy]"), path).toBeNull();
      cleanup();
    }
  });

  it("keeps a member with no workspace on a 3.0 screen", async () => {
    state.session = { hasOrg: true };
    await open("/o/o1/vaults");
    expect(screen.getByTestId("screens-shell")).toBeTruthy();
  });

  // The account's addresses are the profile page, in the new shell, with
  // an org or without one.
  it("draws the new shell around the account page, with or without an org", async () => {
    for (const session of [{ workspaceId: "ws1", hasOrg: true }, {}]) {
      state.session = session;
      for (const path of ["/account", "/account/preferences"]) {
        const page = await open(path);
        expect(
          screen
            .getByTestId("screens-shell")
            .contains(screen.getByTestId("page")),
          path,
        ).toBe(true);
        expect(page.querySelector("[aria-busy]"), path).toBeNull();
        cleanup();
      }
    }
  });
});
