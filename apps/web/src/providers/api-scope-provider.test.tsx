// @vitest-environment jsdom
import { cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const route = vi.hoisted(() => ({ pathname: "/o/org-b/vaults" }));
vi.mock("next/navigation", () => ({ usePathname: () => route.pathname }));

const { ApiScopeProvider, useApiScope } = await import("./api-scope-provider");
const { useQueryKeys } = await import("@/hooks/use-query-keys");
const { getOrganizationId } = await import("@/lib/api-fetch");

const wrapper = ({ children }: { children: ReactNode }) => (
  <ApiScopeProvider>{children}</ApiScopeProvider>
);

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe("ApiScopeProvider", () => {
  it("scopes keys by the route being drawn, not by window.location", () => {
    // Mid-navigation: the router draws org B, the address still names A.
    window.history.replaceState(null, "", "/o/org-a/vaults");
    route.pathname = "/o/org-b/vaults";
    const { result } = renderHook(() => useQueryKeys(), { wrapper });
    expect(result.current.v2.vaults.list("", null)).toEqual([
      "v2",
      "org-b",
      "vaults",
      "list",
      "",
      null,
    ]);
    expect(result.current.org.membership()).toEqual([
      "org",
      "org-b",
      "membership",
    ]);
  });

  it("reads no organization off a page that names none", () => {
    route.pathname = "/account";
    const { result } = renderHook(() => useApiScope(), { wrapper });
    expect(result.current).toEqual({ organizationId: undefined });
  });

  it("keeps the same keys object while the organization stays", () => {
    route.pathname = "/o/org-b";
    const { result, rerender } = renderHook(() => useQueryKeys(), {
      wrapper,
    });
    const first = result.current;
    route.pathname = "/o/org-b/usage";
    rerender();
    expect(result.current).toBe(first);
    route.pathname = "/o/org-c";
    rerender();
    expect(result.current).not.toBe(first);
  });

  it("names no scope outside the provider", () => {
    const { result } = renderHook(() => useQueryKeys());
    expect(result.current.v2.root()).toEqual(["v2", "default"]);
  });

  it("an organization read by name keys as that organization's own pages do", () => {
    // The page that approves a chat app names no organization in its
    // address and reads the vault's own. A switch moved in that
    // organization's settings, or a service changed in the vault, sweeps
    // its own keys: the read has to be under them.
    route.pathname = "/authorize/r1";
    const named = renderHook(() => useQueryKeys("org-b"), { wrapper }).result
      .current;
    route.pathname = "/o/org-b/settings/mcp";
    const own = renderHook(() => useQueryKeys(), { wrapper }).result.current;
    expect(named.v2.orgMcpApps.list()).toEqual(own.v2.orgMcpApps.list());
    expect(named.v2.services.every("v1")).toEqual(own.v2.services.every("v1"));
    // And as the page's own keys name it by name.
    route.pathname = "/authorize/r1";
    const page = renderHook(() => useQueryKeys(), { wrapper }).result.current;
    expect(page.v2.orgMcpApps.root("org-b")).toEqual(own.v2.orgMcpApps.root());
    expect(page.v2.orgMcpApps.list()).not.toEqual(own.v2.orgMcpApps.list());
  });

  it("keeps the same keys object while the organization read by name stays", () => {
    route.pathname = "/authorize/r1";
    const { result, rerender } = renderHook(
      ({ org }: { org: string }) => useQueryKeys(org),
      { wrapper, initialProps: { org: "org-b" } },
    );
    const first = result.current;
    rerender({ org: "org-b" });
    expect(result.current).toBe(first);
    rerender({ org: "org-c" });
    expect(result.current).not.toBe(first);
  });
});

describe("the scope requests send", () => {
  it("is the screen on display once it commits, even when the address is ahead", () => {
    // Back from org B to org A: the browser changed the address first, and
    // org B's screen is still the one on display. A poll it starts now is
    // stored under org B's key, so it must ask for org B.
    route.pathname = "/o/org-b/activity";
    render(<ApiScopeProvider>{null}</ApiScopeProvider>);
    window.history.replaceState(null, "", "/o/org-a");
    expect(getOrganizationId()).toBe("org-b");
  });

  it("follows the next screen as soon as it commits", () => {
    route.pathname = "/o/org-a";
    const view = render(<ApiScopeProvider>{null}</ApiScopeProvider>);
    expect(getOrganizationId()).toBe("org-a");
    route.pathname = "/o/org-b";
    view.rerender(<ApiScopeProvider>{null}</ApiScopeProvider>);
    expect(getOrganizationId()).toBe("org-b");
  });

  it("is the address's before any screen has committed", () => {
    window.history.replaceState(null, "", "/o/org-a/vaults");
    expect(getOrganizationId()).toBe("org-a");
  });
});
