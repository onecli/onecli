// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

/**
 * The dashboard's waiting screen takes the shape of the URL being opened,
 * so a first load fills in where the page will be: the landing's picture on
 * an address that only forwards, the shell under `/o`, the generic
 * shell elsewhere. Never the old centred spinner or "Loading..." text.
 */

const state = vi.hoisted(() => ({ pathname: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => state.pathname }));
vi.mock("next/image", () => ({ default: () => null }));

const { PendingDashboard } = await import("./pending-dashboard");

afterEach(cleanup);

const view = (pathname: string) => {
  state.pathname = pathname;
  return render(<PendingDashboard />).container;
};

describe("PendingDashboard", () => {
  it("leaves the panel empty on the home page, which cannot know its landing yet", () => {
    const page = view("/");
    expect(page.querySelector(".bg-sidebar")).not.toBeNull();
    expect(page.querySelector("[data-pending-landing]")).not.toBeNull();
    expect(page.querySelectorAll("[aria-busy]")).toHaveLength(1);
  });

  it("draws the new shell's frame on any other page", () => {
    const page = view("/org/o1/unknown");
    expect(page.querySelector(".bg-sidebar")).not.toBeNull();
    expect(page.querySelector("[data-pending-landing]")).toBeNull();
    expect(page.querySelector(".max-w-6xl [aria-busy]")).not.toBeNull();
  });

  // An address that only forwards leads to a page nobody can name yet (a
  // vault the `/v2` lookup has not found yet): the landing's picture, not
  // a guessed page of blocks.
  it("draws the landing skeleton on an address that only forwards", () => {
    for (const path of ["/org", "/o/o1/settings"]) {
      const page = view(path);
      expect(page.querySelector("[data-pending-landing]"), path).not.toBeNull();
      expect(page.querySelectorAll("[aria-busy]"), path).toHaveLength(1);
      cleanup();
    }
  });

  it("draws the new shell's frame on a screen and the profile, with no old rail", () => {
    for (const path of [
      "/o/o1",
      "/o/o1/vaults",
      "/o/o1/v/v1",
      "/account",
      "/account/preferences",
    ]) {
      const page = view(path);
      expect(page.querySelector(".bg-sidebar"), path).not.toBeNull();
      expect(page.querySelector(".max-w-6xl [aria-busy]"), path).not.toBeNull();
      expect(page.querySelector("[data-pending-landing]"), path).toBeNull();
      expect(page.querySelector(".bg-canvas"), path).toBeNull();
      cleanup();
    }
  });

  it("draws the page it is given in the shell's panel, in place of the blocks", () => {
    state.pathname = "/o/o1/v/v1/sessions";
    const page = render(
      <PendingDashboard page={<p data-testid="own">own picture</p>} />,
    ).container;
    expect(page.querySelector(".max-w-6xl [data-testid=own]")).not.toBeNull();
    expect(page.querySelector(".max-w-6xl [aria-busy]")).toBeNull();
  });

  it("never falls back to a spinner or loading text", () => {
    for (const path of ["/", "/v/v1", "/org/o1", "/o/o1"]) {
      const page = view(path);
      expect(page.querySelector(".animate-spin")).toBeNull();
      expect(page.textContent).not.toContain("Loading...");
      cleanup();
    }
  });
});
