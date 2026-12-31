// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The connect pages need a signed-in person. A signed-out one goes to sign
 * in, and the page they were on is parked so they come back to it: the path
 * only, so whatever the address held after it never reaches storage, but
 * for an agent's connect link and the request an approve link names, whose
 * queries are rebuilt from known parts.
 */

const auth = { isAuthenticated: false, isLoading: false };
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => auth }));

const replace = vi.fn();
const nav = { pathname: "/app-connect" };
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  usePathname: () => nav.pathname,
}));

import ConnectLayout from "./layout";

beforeEach(() => {
  replace.mockReset();
  localStorage.clear();
  auth.isAuthenticated = false;
  auth.isLoading = false;
  nav.pathname = "/app-connect";
});

afterEach(() => {
  cleanup();
  window.history.replaceState(null, "", "/");
});

describe("the connect layout", () => {
  it("sends a signed-out person to sign in", () => {
    render(<ConnectLayout>page</ConnectLayout>);
    expect(replace).toHaveBeenCalledWith("/auth/login");
  });

  it("parks an agent's connect link, so sign-in comes back to it", () => {
    nav.pathname = "/v/v1";
    window.history.replaceState(null, "", "/v/v1?add=gmail&x=1");
    render(<ConnectLayout>page</ConnectLayout>);
    expect(localStorage.getItem("postAuthCallbackUrl")).toBe("/v/v1?add=gmail");
  });

  it("parks nothing for a page that is not a return page", () => {
    render(<ConnectLayout>page</ConnectLayout>);
    expect(replace).toHaveBeenCalledWith("/auth/login");
    expect(localStorage.getItem("postAuthCallbackUrl")).toBeNull();
  });

  it("parks the approve page with both its ids, so the person comes back to the request", () => {
    nav.pathname = "/approve/copcsrsijyrrnlim/cmfx3k2a90001abcd";
    render(<ConnectLayout>page</ConnectLayout>);
    expect(replace).toHaveBeenCalledWith("/auth/login");
    expect(localStorage.getItem("postAuthCallbackUrl")).toBe(
      "/approve/copcsrsijyrrnlim/cmfx3k2a90001abcd",
    );
  });

  it("parks the request an approve link names, so sign-in opens that one", () => {
    nav.pathname = "/approve/copcsrsijyrrnlim/cmfx3k2a90001abcd";
    window.history.replaceState(null, "", `${nav.pathname}?request=r1&x=1`);
    render(<ConnectLayout>page</ConnectLayout>);
    expect(localStorage.getItem("postAuthCallbackUrl")).toBe(
      "/approve/copcsrsijyrrnlim/cmfx3k2a90001abcd?request=r1",
    );
  });

  it("parks nothing and stays for a signed-in person", () => {
    auth.isAuthenticated = true;
    render(<ConnectLayout>page</ConnectLayout>);
    expect(replace).not.toHaveBeenCalled();
    expect(localStorage.getItem("postAuthCallbackUrl")).toBeNull();
  });

  it("while the sign-in is checked, draws the approve page's own skeleton, not a spinner", () => {
    nav.pathname = "/approve/copcsrsijyrrnlim/cmfx3k2a90001abcd";
    auth.isLoading = true;
    const { container } = render(<ConnectLayout>page</ConnectLayout>);
    expect(container.querySelector("main[aria-busy='true']")).not.toBeNull();
    expect(container.querySelector(".animate-spin")).toBeNull();
    expect(container.textContent).not.toContain("page");
  });

  it("parks the page that answers a chat app's request by its path alone", () => {
    nav.pathname = "/authorize/3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f";
    window.history.replaceState(null, "", `${nav.pathname}?x=1`);
    render(<ConnectLayout>page</ConnectLayout>);
    expect(replace).toHaveBeenCalledWith("/auth/login");
    expect(localStorage.getItem("postAuthCallbackUrl")).toBe(nav.pathname);
  });

  it("while the sign-in is checked, draws that page's own skeleton too", () => {
    nav.pathname = "/authorize/3f2a9c1e-7b4d-4e8a-9c0f-1a2b3c4d5e6f";
    auth.isLoading = true;
    const { container } = render(<ConnectLayout>page</ConnectLayout>);
    expect(container.querySelector("main[aria-busy='true']")).not.toBeNull();
    expect(container.querySelector(".animate-spin")).toBeNull();
  });

  it("draws a spinner for a page with no skeleton of its own", () => {
    auth.isLoading = true;
    const { container } = render(<ConnectLayout>page</ConnectLayout>);
    expect(container.querySelector(".animate-spin")).not.toBeNull();
    expect(container.querySelector("main")).toBeNull();
  });
});
