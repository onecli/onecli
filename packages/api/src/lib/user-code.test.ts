import { describe, expect, it } from "vitest";
import {
  USER_CODE_ALPHABET,
  formatUserCode,
  makeUserCode,
  normalizeUserCode,
  userCodeFrom,
} from "./user-code";

describe("the code a person types", () => {
  it("is 8 letters of the 20-letter alphabet, with no vowel and no digit", () => {
    expect(USER_CODE_ALPHABET).toBe("BCDFGHJKLMNPQRSTVWXZ");
    for (let n = 0; n < 500; n += 1) {
      expect(makeUserCode()).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/);
    }
  });

  it("draws every letter, and none far more often than another", () => {
    const seen = new Map<string, number>();
    const draws = 4000;
    for (let n = 0; n < draws; n += 1) {
      for (const letter of makeUserCode()) {
        seen.set(letter, (seen.get(letter) ?? 0) + 1);
      }
    }
    expect([...seen.keys()].sort().join("")).toBe(USER_CODE_ALPHABET);
    // 32000 letters over 20: 1600 each. A biased draw (a plain `% 20` of a
    // byte) gives the first 16 letters 1.08 times the last 4.
    const expected = (draws * 8) / USER_CODE_ALPHABET.length;
    for (const count of seen.values()) {
      expect(count).toBeGreaterThan(expected * 0.85);
      expect(count).toBeLessThan(expected * 1.15);
    }
  });

  it("does not repeat over 2000 codes", () => {
    const codes = new Set<string>();
    for (let n = 0; n < 2000; n += 1) codes.add(makeUserCode());
    expect(codes.size).toBe(2000);
  });

  it("is shown as two groups of four", () => {
    expect(formatUserCode("KTRMDQWX")).toBe("KTRM-DQWX");
  });

  it("is read back from what a person types", () => {
    for (const typed of [
      "KTRMDQWX",
      "KTRM-DQWX",
      "ktrm-dqwx",
      " ktrm dqwx ",
      "K-T-R-M-D-Q-W-X",
    ]) {
      expect(normalizeUserCode(typed)).toBe("KTRMDQWX");
    }
  });

  it("refuses what cannot be a code", () => {
    for (const typed of [
      "",
      "KTRM",
      "KTRMDQWXB",
      // A vowel, a digit, a look-alike.
      "KTRMDQWA",
      "KTRMDQW1",
      "KTRMDQWO",
      "KTRM_DQWX",
      "KTRM/DQWX",
      "%' OR 1=1",
    ]) {
      expect(normalizeUserCode(typed)).toBeNull();
    }
  });
});

describe("the code that belongs to a seed", () => {
  it("is the same every time, and a code like any other", () => {
    const code = userCodeFrom("oc_claim_example");
    expect(code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{8}$/);
    expect(userCodeFrom("oc_claim_example")).toBe(code);
    expect(normalizeUserCode(formatUserCode(code))).toBe(code);
  });

  it("differs from seed to seed", () => {
    const codes = new Set<string>();
    for (let n = 0; n < 2000; n += 1)
      codes.add(userCodeFrom(`seed-${String(n)}`));
    expect(codes.size).toBe(2000);
  });

  it("draws every letter, and none far more often than another", () => {
    const seen = new Map<string, number>();
    const draws = 4000;
    for (let n = 0; n < draws; n += 1) {
      for (const letter of userCodeFrom(`seed-${String(n)}`)) {
        seen.set(letter, (seen.get(letter) ?? 0) + 1);
      }
    }
    expect([...seen.keys()].sort().join("")).toBe(USER_CODE_ALPHABET);
    const expected = (draws * 8) / USER_CODE_ALPHABET.length;
    for (const count of seen.values()) {
      expect(count).toBeGreaterThan(expected * 0.85);
      expect(count).toBeLessThan(expected * 1.15);
    }
  });
});
