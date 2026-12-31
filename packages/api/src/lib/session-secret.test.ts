import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assertOneSessionSecret,
  isMissingSessionSecret,
  sessionSecret,
} from "./session-secret";

afterEach(() => {
  vi.unstubAllEnvs();
});

// A value shaped like the library's list, which must never reach a message.
const LIST = "1:do-not-echo-this-session-secret";

const PRIMARY = "primary-session-secret-primary-session-secret";
const FALLBACK = "fallback-session-secret-fallback-session-secret";

// The gateway picks its secret by the same rule (`pick_session_secret` in
// apps/gateway/crates/context/src/auth.rs), and checks there the cookies the
// API signs. Each case below has a twin in that file's tests.
describe("sessionSecret", () => {
  it("is BETTER_AUTH_SECRET when both are set", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", PRIMARY);
    vi.stubEnv("AUTH_SECRET", FALLBACK);
    expect(sessionSecret()).toBe(PRIMARY);
  });

  it("is AUTH_SECRET when BETTER_AUTH_SECRET is unset", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", undefined);
    vi.stubEnv("AUTH_SECRET", FALLBACK);
    expect(sessionSecret()).toBe(FALLBACK);
  });

  it("is AUTH_SECRET when BETTER_AUTH_SECRET is empty or only spaces", () => {
    // An env file can hold an empty `BETTER_AUTH_SECRET=` line.
    vi.stubEnv("AUTH_SECRET", FALLBACK);
    for (const blank of ["", "   "]) {
      vi.stubEnv("BETTER_AUTH_SECRET", blank);
      expect(sessionSecret()).toBe(FALLBACK);
    }
  });

  it("is nothing when neither holds anything but spaces", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", " ");
    vi.stubEnv("AUTH_SECRET", undefined);
    expect(sessionSecret()).toBeUndefined();
    vi.stubEnv("AUTH_SECRET", "");
    expect(sessionSecret()).toBeUndefined();
  });

  it("is the value exactly as set, the bytes the gateway checks with", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", ` ${PRIMARY} `);
    expect(sessionSecret()).toBe(` ${PRIMARY} `);
  });
});

describe("isMissingSessionSecret", () => {
  it("is false with only AUTH_SECRET, which the API signs with", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    vi.stubEnv("AUTH_SECRET", FALLBACK);
    expect(isMissingSessionSecret()).toBe(false);
  });

  it("is true when neither holds anything but spaces", () => {
    vi.stubEnv("BETTER_AUTH_SECRET", "  ");
    vi.stubEnv("AUTH_SECRET", undefined);
    expect(isMissingSessionSecret()).toBe(true);
  });
});

describe("assertOneSessionSecret", () => {
  it("passes when BETTER_AUTH_SECRETS is unset", () => {
    vi.stubEnv("BETTER_AUTH_SECRETS", undefined);
    expect(() => assertOneSessionSecret()).not.toThrow();
  });

  it("passes when BETTER_AUTH_SECRETS is empty, which the library ignores too", () => {
    vi.stubEnv("BETTER_AUTH_SECRETS", "");
    expect(() => assertOneSessionSecret()).not.toThrow();
  });

  it("refuses a list, naming the variable to use instead", () => {
    vi.stubEnv("BETTER_AUTH_SECRETS", LIST);
    expect(() => assertOneSessionSecret()).toThrow(
      /BETTER_AUTH_SECRETS is set.*Unset BETTER_AUTH_SECRETS and keep the secret in BETTER_AUTH_SECRET\./s,
    );
  });

  it("refuses a value of only spaces, which the library would act on too", () => {
    vi.stubEnv("BETTER_AUTH_SECRETS", "   ");
    expect(() => assertOneSessionSecret()).toThrow(/BETTER_AUTH_SECRETS/);
  });

  it("never repeats the value it refuses", () => {
    vi.stubEnv("BETTER_AUTH_SECRETS", LIST);
    let message = "";
    try {
      assertOneSessionSecret();
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).not.toBe("");
    expect(message).not.toContain("do-not-echo-this-session-secret");
  });
});
