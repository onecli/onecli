// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * The connect pages need a signed-in person. A signed-out one goes to sign
 * in, and the page they were on is parked so they come back to it: the path
 * only, so whatever the address held after it never reaches storage.
 */

const auth = { isAuthenticated: false, isLoading: false };
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => auth }));

const replace = vi.fn();
const nav = { pathname: "/start-session" };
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
  nav.pathname = "/start-session";
});

afterEach(() => {
  cleanup();
});

describe("the connect layout", () => {
  it("parks the page's path and sends a signed-out person to sign in", () => {
    render(<ConnectLayout>page</ConnectLayout>);
    expect(replace).toHaveBeenCalledWith("/auth/login");
    expect(localStorage.getItem("postAuthCallbackUrl")).toBe("/start-session");
  });

  it("never parks a query, even when the address had one", () => {
    // usePathname has no query by contract. The address is set too, to
    // show a code in it is not what gets parked.
    window.history.replaceState(null, "", "/start-session?code=KTRM-DQWX");
    render(<ConnectLayout>page</ConnectLayout>);
    expect(localStorage.getItem("postAuthCallbackUrl")).toBe("/start-session");
    expect(JSON.stringify({ ...localStorage })).not.toContain("KTRM");
    window.history.replaceState(null, "", "/");
  });

  it("parks nothing for a page that is not a return page", () => {
    nav.pathname = "/app-connect";
    render(<ConnectLayout>page</ConnectLayout>);
    expect(replace).toHaveBeenCalledWith("/auth/login");
    expect(localStorage.getItem("postAuthCallbackUrl")).toBeNull();
  });

  it("parks nothing and stays for a signed-in person", () => {
    auth.isAuthenticated = true;
    render(<ConnectLayout>page</ConnectLayout>);
    expect(replace).not.toHaveBeenCalled();
    expect(localStorage.getItem("postAuthCallbackUrl")).toBeNull();
  });
});
