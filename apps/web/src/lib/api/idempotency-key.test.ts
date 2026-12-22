import { afterEach, describe, expect, it, vi } from "vitest";
import { newIdempotencyKey } from "./idempotency-key";

/** What the API takes: 1 to 255 visible characters. */
const VALID_KEY = /^[\x21-\x7e]{1,255}$/;

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("newIdempotencyKey", () => {
  it("is a key the API takes, and a new one each time", () => {
    const keys = new Set(Array.from({ length: 50 }, newIdempotencyKey));
    expect(keys.size).toBe(50);
    for (const key of keys) expect(key).toMatch(VALID_KEY);
  });

  // Plain http on a local network: the page has no `crypto.randomUUID`.
  it("still makes a key where randomUUID does not exist", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: (bytes: Uint8Array) => {
        bytes.forEach((_, i) => (bytes[i] = (i * 37 + 5) % 256));
        return bytes;
      },
    });
    const key = newIdempotencyKey();
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(key).toMatch(VALID_KEY);
  });
});
