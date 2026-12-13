import { afterEach, describe, expect, it, vi } from "vitest";
import { assertOneSessionSecret } from "./session-secret";

afterEach(() => {
  vi.unstubAllEnvs();
});

// A value shaped like the library's list, which must never reach a message.
const LIST = "1:do-not-echo-this-session-secret";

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
