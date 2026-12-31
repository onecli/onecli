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
  return { pathname: "/", session, holdSession: false };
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
  apiFetch: () =>
    state.holdSession
      ? new Promise<Response>(() => {})
      : Promise.resolve(
          new Response(JSON.stringify(state.session), { status: 200 }),
        ),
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
  state.holdSession = false;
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
  it("keeps the landing skeleton up on an address that only forwards, the page in its panel", async () => {
    for (const path of ["/org", "/o/o1/settings"]) {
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

  // The organization's screens draw the new shell, like every page that renders.
  it("draws the new shell around every screen", async () => {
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

  // A first load: while the session check runs, the shell's skeleton holds
  // the page's own picture, so the page lands where it stood.
  it("draws the page's own skeleton while the session check runs", async () => {
    state.holdSession = true;
    for (const [path, words] of [
      ["/o/o1/v/v1/sessions", "Loading agent sessions"],
      ["/o/o1/settings/rules", "Loading the rules"],
      ["/account", "Loading your account"],
    ] as const) {
      await open(path);
      expect(screen.queryByTestId("screens-shell"), path).toBeNull();
      expect(screen.getByText(words), path).toBeInTheDocument();
      expect(screen.queryByTestId("page"), path).toBeNull();
      cleanup();
    }
  });

  it("keeps a member with no vault on a screen", async () => {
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
