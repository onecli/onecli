import { describe, expect, it } from "vitest";
import { Prisma } from "@onecli/db";
import {
  USER_CODE_ALPHABET,
  formatUserCode,
  isUserCodeClash,
  makeUserCode,
  normalizeUserCode,
} from "./agent-session-request-service";

const p2002 = (target: unknown) =>
  new Prisma.PrismaClientKnownRequestError("Unique constraint failed", {
    code: "P2002",
    clientVersion: "test",
    meta: { target },
  });

describe("isUserCodeClash", () => {
  it("retries a clash on the code's own column", () => {
    expect(isUserCodeClash(p2002(["userCodeHash"]))).toBe(true);
    expect(
      isUserCodeClash(p2002("agent_session_requests_user_code_hash_key")),
    ).toBe(true);
  });

  it("rethrows a clash on any other column", () => {
    expect(isUserCodeClash(p2002(["pollTokenHash"]))).toBe(false);
    expect(isUserCodeClash(p2002(undefined))).toBe(false);
    expect(isUserCodeClash({ code: "P2002" })).toBe(false);
  });
});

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
