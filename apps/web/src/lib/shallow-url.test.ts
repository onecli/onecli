// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { pushUrl, replaceUrl } from "./shallow-url";

/** Shallow URL moves: the address and the history, nothing else. */

afterEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("shallow URL moves", () => {
  it("pushUrl adds an entry Back returns from", () => {
    window.history.replaceState(null, "", "/o/o1/v/v1");
    const before = window.history.length;
    pushUrl("/o/o1/v/v1?tab=activity");
    expect(window.location.pathname).toBe("/o/o1/v/v1");
    expect(window.location.search).toBe("?tab=activity");
    expect(window.history.length).toBe(before + 1);
  });

  it("pushUrl to the address already shown adds no entry, so one click is one step back", () => {
    window.history.replaceState(null, "", "/o/o1/v/v1/access");
    const before = window.history.length;
    pushUrl("/o/o1/v/v1/access?tab=machines");
    // A tab reports its change twice for one click.
    pushUrl("/o/o1/v/v1/access?tab=machines");
    expect(window.location.search).toBe("?tab=machines");
    expect(window.history.length).toBe(before + 1);
  });

  it("replaceUrl rewrites the entry it is on", () => {
    window.history.replaceState(null, "", "/o/o1/vaults");
    const before = window.history.length;
    replaceUrl("/o/o1/vaults?q=eng");
    expect(window.location.search).toBe("?q=eng");
    expect(window.history.length).toBe(before);
  });
});
