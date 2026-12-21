// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetClaimLink, takeClaimLink } from "./claim-link";

const TOKEN = `oc_claim_${"Ab3".repeat(14)}Z`;
const OTHER = `oc_claim_${"x".repeat(43)}`;

/** Opens the page at an address, as a person who followed a link. */
const open = (address: string) =>
  window.history.replaceState(null, "", address);

/** Everything a script, a server or another tab could read the token from. */
const leaks = () =>
  [
    window.location.href,
    document.cookie,
    JSON.stringify({ ...localStorage }),
  ].join(" ");

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-15T10:00:00.000Z"));
});
afterEach(() => {
  vi.useRealTimers();
  sessionStorage.clear();
  localStorage.clear();
  open("/");
});

describe("the claim link's token", () => {
  it("is read from the fragment and leaves the address at once", () => {
    open(`/claim#${TOKEN}`);
    expect(takeClaimLink()).toEqual({ kind: "token", claimToken: TOKEN });
    expect(window.location.pathname).toBe("/claim");
    expect(window.location.hash).toBe("");
    expect(window.location.search).toBe("");
  });

  it("is never put in a query, a cookie or storage other tabs read", () => {
    open(`/claim#${TOKEN}`);
    takeClaimLink();
    expect(leaks()).not.toContain(TOKEN);
    expect(leaks()).not.toContain("oc_claim_");
  });

  it("takes a query off the address with the fragment", () => {
    open(`/claim?utm_source=mail#${TOKEN}`);
    takeClaimLink();
    expect(window.location.href).toBe(`${window.location.origin}/claim`);
  });

  // The person signs in and comes back to `/claim` alone.
  it("is still there after a sign-in, in this tab", () => {
    open(`/claim#${TOKEN}`);
    takeClaimLink();
    open("/auth/login");
    open("/claim");
    expect(takeClaimLink()).toEqual({ kind: "token", claimToken: TOKEN });
  });

  it("is forgotten once the claim is done, or the link is dead", () => {
    open(`/claim#${TOKEN}`);
    takeClaimLink();
    forgetClaimLink();
    expect(sessionStorage.length).toBe(0);
    expect(takeClaimLink()).toEqual({ kind: "none" });
  });

  it("is forgotten after half an hour, whatever happens", () => {
    open(`/claim#${TOKEN}`);
    takeClaimLink();
    vi.advanceTimersByTime(29 * 60_000);
    expect(takeClaimLink()).toEqual({ kind: "token", claimToken: TOKEN });
    vi.advanceTimersByTime(60_000);
    expect(takeClaimLink()).toEqual({ kind: "none" });
    expect(sessionStorage.length).toBe(0);
  });

  it("is replaced by the next link opened in the tab", () => {
    open(`/claim#${TOKEN}`);
    takeClaimLink();
    open(`/claim#${OTHER}`);
    expect(takeClaimLink()).toEqual({ kind: "token", claimToken: OTHER });
    open("/claim");
    expect(takeClaimLink()).toEqual({ kind: "token", claimToken: OTHER });
  });
});

describe("a claim link with no token", () => {
  it("is the mailed link: the page asks for the code", () => {
    open("/claim");
    expect(takeClaimLink()).toEqual({ kind: "none" });
    expect(sessionStorage.length).toBe(0);
  });

  it.each([
    ["cut short", "oc_claim_abc"],
    ["another kind of key", `oc_device_${"a".repeat(43)}`],
    ["markup", `oc_claim_${"a".repeat(40)}<b>`],
    ["an address", "https://evil.example/claim"],
  ])(
    "a fragment that is no token (%s) is broken, kept nowhere and taken off the address",
    (_what, fragment) => {
      open(`/claim#${fragment}`);
      expect(takeClaimLink()).toEqual({ kind: "broken" });
      expect(window.location.hash).toBe("");
      expect(sessionStorage.length).toBe(0);
    },
  );

  it("a broken link forgets the token of an earlier one", () => {
    open(`/claim#${TOKEN}`);
    takeClaimLink();
    open("/claim#oc_claim_abc");
    expect(takeClaimLink()).toEqual({ kind: "broken" });
    open("/claim");
    expect(takeClaimLink()).toEqual({ kind: "none" });
  });

  it.each([
    ["not JSON", "{"],
    ["another shape", JSON.stringify({ claimToken: 7, until: "soon" })],
    [
      "a value that is no token",
      JSON.stringify({ claimToken: "//evil.example", until: 9e15 }),
    ],
  ])("what the tab kept is dropped when it is %s", (_what, stored) => {
    sessionStorage.setItem("onecli.claim-link", stored);
    open("/claim");
    expect(takeClaimLink()).toEqual({ kind: "none" });
    expect(sessionStorage.length).toBe(0);
  });
});

describe("a browser that gives no storage", () => {
  it("still reads the link for this page view", () => {
    const blocked = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("denied", "SecurityError");
      });
    open(`/claim#${TOKEN}`);
    expect(takeClaimLink()).toEqual({ kind: "token", claimToken: TOKEN });
    expect(window.location.hash).toBe("");
    blocked.mockRestore();
  });
});
