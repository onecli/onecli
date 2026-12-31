import { afterEach, describe, expect, it, vi } from "vitest";
import { askGrant } from "./ask-grant";

const CREDENTIALS = { access_token: "key-EXAMPLE" };

afterEach(() => {
  vi.useRealTimers();
});

describe("askGrant", () => {
  it("gives the provider's answer", async () => {
    const read = vi.fn().mockResolvedValue(["app:checked", "app:write"]);
    expect(await askGrant(read, CREDENTIALS)).toEqual([
      "app:checked",
      "app:write",
    ]);
    expect(read).toHaveBeenCalledWith(CREDENTIALS);
  });

  it("gives an empty answer as it is", async () => {
    expect(await askGrant(async () => [], CREDENTIALS)).toEqual([]);
  });

  it("gives null for no answer", async () => {
    expect(await askGrant(async () => null, CREDENTIALS)).toBeNull();
  });

  it("gives null when the question rejects, and nothing of the error", async () => {
    const read = vi.fn().mockRejectedValue(new Error("boom key-EXAMPLE"));
    expect(await askGrant(read, CREDENTIALS)).toBeNull();
  });

  it("gives null when the question throws before it returns a promise", async () => {
    const read = (): Promise<string[] | null> => {
      throw new Error("boom key-EXAMPLE");
    };
    expect(await askGrant(read, CREDENTIALS)).toBeNull();
  });

  it.each([
    ["a string", "app:checked"],
    ["an object", { scopes: [] }],
    ["a list with something that is not a string", ["app:checked", 1]],
    ["nothing", undefined],
  ])("gives null for an answer that is %s", async (_name, answer) => {
    const read = (() => answer) as unknown as () => Promise<string[] | null>;
    expect(await askGrant(read, CREDENTIALS)).toBeNull();
  });

  it("stops waiting for a question that never ends", async () => {
    vi.useFakeTimers();
    const asked = askGrant(() => new Promise(() => {}), CREDENTIALS, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await asked).toBeNull();
  });

  it("leaves no timer behind once answered", async () => {
    vi.useFakeTimers();
    await askGrant(async () => ["app:checked"], CREDENTIALS, 1000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
