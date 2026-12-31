import { describe, expect, it } from "vitest";
import { isCodeChallenge, isCodeVerifier, provesChallenge } from "./pkce";

// The pair of RFC 7636, appendix B.
const VERIFIER = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const CHALLENGE = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

describe("isCodeChallenge", () => {
  it("takes the 43 base64url characters of a SHA-256", () => {
    expect(isCodeChallenge(CHALLENGE)).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["one character short", CHALLENGE.slice(1)],
    ["one character long", `${CHALLENGE}A`],
    ["padded", `${CHALLENGE.slice(0, 42)}=`],
    ["plain base64", `${CHALLENGE.slice(0, 42)}+`],
    ["followed by a line break", `${CHALLENGE}\n`],
  ])("refuses one that is %s", (_what, value) => {
    expect(isCodeChallenge(value)).toBe(false);
  });
});

describe("isCodeVerifier", () => {
  it.each([
    ["the RFC's own", VERIFIER],
    ["43 characters, the shortest", "a".repeat(43)],
    ["128 characters, the longest", "a".repeat(128)],
    ["every unreserved mark", `${"a".repeat(40)}-._~`],
  ])("takes %s", (_what, value) => {
    expect(isCodeVerifier(value)).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["42 characters", "a".repeat(42)],
    ["129 characters", "a".repeat(129)],
    ["ended by a space", `${"a".repeat(42)} `],
    ["ended by a plus", `${"a".repeat(42)}+`],
    ["followed by a line break", `${"a".repeat(43)}\n`],
  ])("refuses one that is %s", (_what, value) => {
    expect(isCodeVerifier(value)).toBe(false);
  });
});

describe("provesChallenge", () => {
  it("is true for the verifier behind the challenge", () => {
    expect(provesChallenge(VERIFIER, CHALLENGE)).toBe(true);
  });

  it("is false for another verifier", () => {
    expect(provesChallenge(`${VERIFIER.slice(0, 42)}l`, CHALLENGE)).toBe(false);
  });

  it("is false when the challenge is sent as its own verifier", () => {
    expect(provesChallenge(CHALLENGE, CHALLENGE)).toBe(false);
  });

  it("is false, and does not throw, for a challenge of another length", () => {
    expect(provesChallenge(VERIFIER, CHALLENGE.slice(0, 10))).toBe(false);
    expect(provesChallenge(VERIFIER, "")).toBe(false);
  });
});
