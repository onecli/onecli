// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { EMPTY_KEY_DRAFT, parkKeyDraft, takeKeyDraft } from "./key-draft";

const STORAGE_KEY = "onecli:new-api-key-draft";

afterEach(() => {
  window.sessionStorage.clear();
  window.localStorage.clear();
});

describe("a new key's draft, kept over a sign-in", () => {
  it("starts empty: no name, Manage only, 90 days", () => {
    expect(EMPTY_KEY_DRAFT).toEqual({
      name: "",
      permissions: ["manage"],
      expiry: "90",
    });
  });

  it("comes back as it was parked, once", () => {
    parkKeyDraft("o1", {
      name: "CI deploy script",
      permissions: ["manage", "approve"],
      expiry: "365",
    });
    expect(takeKeyDraft("o1")).toEqual({
      name: "CI deploy script",
      permissions: ["manage", "approve"],
      expiry: "365",
    });
    expect(takeKeyDraft("o1")).toBeNull();
  });

  it("is kept for the tab only, never in storage that outlives it", () => {
    parkKeyDraft("o1", { name: "n", permissions: ["manage"], expiry: "30" });
    expect(window.sessionStorage.getItem(STORAGE_KEY)).not.toBeNull();
    expect(window.localStorage.length).toBe(0);
  });

  it("stores the name, the permissions, the expiry and the organization, and nothing else", () => {
    parkKeyDraft("o1", { name: "n", permissions: ["approve"], expiry: "none" });
    const stored: unknown = JSON.parse(
      window.sessionStorage.getItem(STORAGE_KEY) ?? "null",
    );
    expect(stored).toEqual({
      orgId: "o1",
      name: "n",
      permissions: ["approve"],
      expiry: "none",
    });
  });

  // The fence: a draft typed in one organization must not open in another.
  it("is not given to another organization, and is gone after the try", () => {
    parkKeyDraft("o1", { name: "n", permissions: ["manage"], expiry: "30" });
    expect(takeKeyDraft("o2")).toBeNull();
    expect(takeKeyDraft("o1")).toBeNull();
  });

  it("is null when nothing was parked", () => {
    expect(takeKeyDraft("o1")).toBeNull();
  });

  it.each([
    ["not JSON", "{"],
    ["a list", "[]"],
    [
      "a name that is not text",
      '{"orgId":"o1","name":7,"permissions":[],"expiry":"30"}',
    ],
    [
      "a name longer than the API takes",
      JSON.stringify({
        orgId: "o1",
        name: "x".repeat(65),
        permissions: ["manage"],
        expiry: "30",
      }),
    ],
    [
      "an expiry that is not a choice",
      '{"orgId":"o1","name":"n","permissions":[],"expiry":"9999"}',
    ],
    [
      "permissions that are not a list",
      '{"orgId":"o1","name":"n","permissions":"manage","expiry":"30"}',
    ],
  ])("refuses %s, and removes it", (_what, raw) => {
    window.sessionStorage.setItem(STORAGE_KEY, raw);
    expect(takeKeyDraft("o1")).toBeNull();
    expect(window.sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("keeps only permissions the API has, in the API's order", () => {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        orgId: "o1",
        name: "n",
        permissions: ["approve", "owner", 3, "manage"],
        expiry: "30",
      }),
    );
    expect(takeKeyDraft("o1")?.permissions).toEqual(["manage", "approve"]);
  });

  // A draft parked before the use permission was removed.
  it("drops the use permission a draft was parked with", () => {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        orgId: "o1",
        name: "n",
        permissions: ["use", "approve"],
        expiry: "30",
      }),
    );
    expect(takeKeyDraft("o1")?.permissions).toEqual(["approve"]);
  });
});
