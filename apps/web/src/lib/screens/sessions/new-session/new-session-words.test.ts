import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  authKeyName,
  authKeyRefusalWords,
  startRefusalWords,
} from "./new-session-words";
import {
  FROM_ENV_COMMAND,
  apiHostOf,
  connectCommand,
  isTokenPlace,
  selfHostApi,
} from "../session-token-words";
import { HOSTED_API_ORIGIN } from "@/lib/screens/onboarding/connect-prompt";

const refusal = (status: number, message = "from the api") =>
  new V2ApiError({ status, code: null, message, details: [], requestId: null });

describe("authKeyName", () => {
  it("is the moment it was made, to the second, and a tag", () => {
    expect(authKeyName(new Date(2026, 11, 16, 17, 24, 5), "a1b2")).toBe(
      "Key of Dec 16, 17:24:05 a1b2",
    );
  });

  it("gives two keys made in the same second their own tags", () => {
    const at = new Date(2026, 11, 16, 17, 24, 5);
    const names = new Set(Array.from({ length: 20 }, () => authKeyName(at)));
    expect(names.size).toBeGreaterThan(1);
    for (const name of names)
      expect(name).toMatch(/^Key of Dec 16, 17:24:05 [0-9a-z]{4}$/);
  });
});

describe("authKeyRefusalWords", () => {
  it("says who can, on a 403", () => {
    expect(authKeyRefusalWords(refusal(403))).toBe(
      "Only a manager of this vault can.",
    );
  });

  it("gives the API's words when the server cannot make one", () => {
    expect(authKeyRefusalWords(refusal(503, "Keys are off."))).toBe(
      "Keys are off.",
    );
  });

  it("says to try again otherwise", () => {
    expect(authKeyRefusalWords(new Error("offline"))).toBe(
      "Could not create it. Try again.",
    );
  });
});

describe("startRefusalWords", () => {
  it("gives the API's words for a limit", () => {
    expect(startRefusalWords(refusal(409, "Your plan allows 5."))).toBe(
      "Your plan allows 5.",
    );
  });

  it("says a ticked service is gone, on a 404", () => {
    expect(startRefusalWords(refusal(404))).toMatch(
      /^A service you ticked is no longer in this vault/,
    );
  });
});

describe("the token's places", () => {
  it("knows its two places", () => {
    expect(isTokenPlace("terminal")).toBe(true);
    expect(isTokenPlace("env")).toBe(true);
    expect(isTokenPlace("variable")).toBe(false);
  });

  it("reads the token at the prompt, never from the command line", () => {
    expect(connectCommand(HOSTED_API_ORIGIN)).toBe("onecli connect --token -");
  });

  it("names a self-host's API before it", () => {
    expect(connectCommand("https://onecli.acme.dev/")).toBe(
      "ONECLI_API_HOST=https://onecli.acme.dev onecli connect --token -",
    );
    expect(selfHostApi(HOSTED_API_ORIGIN)).toBeNull();
    expect(apiHostOf("https://onecli.acme.dev/v1")).toBe(
      "https://onecli.acme.dev",
    );
  });

  it("CI and Docker read it from the environment", () => {
    expect(FROM_ENV_COMMAND).toBe("onecli connect --from-env");
  });
});
