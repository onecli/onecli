import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  AUTH_KEY_EXPIRY_OPTIONS,
  DEFAULT_AUTH_KEY_EXPIRY,
  UNUSED_AFTER_DAYS,
  authKeyCountLabel,
  authKeyLines,
  changeIdentityProblem,
  createAuthKeyProblem,
  createIdentityProblem,
  deleteIdentityProblem,
  deleteSentence,
  identityDescriptionProblem,
  identityNameProblem,
  identitySessionsWords,
  isAuthKeyExpiryChoice,
  isUnused,
  liveSessionCountLabel,
  madeByLabel,
  pauseSentence,
  revokeAuthKeyProblem,
} from "./identity-words";

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "the API's own words",
    details: [],
    requestId: "req-7",
  });

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const daysAgo = (days: number) => new Date(NOW - days * DAY_MS).toISOString();

describe("the choices of an auth key's end", () => {
  it("offers 30 days, 90 days and one year, and never no expiry", () => {
    expect(AUTH_KEY_EXPIRY_OPTIONS.map((o) => o.label)).toEqual([
      "30 days",
      "90 days",
      "One year",
    ]);
    expect(isAuthKeyExpiryChoice("none")).toBe(false);
    expect(isAuthKeyExpiryChoice("365")).toBe(true);
  });

  it("starts on 90 days", () => {
    expect(DEFAULT_AUTH_KEY_EXPIRY).toBe("90");
  });
});

describe("isUnused", () => {
  it("is not unused the day before the limit, and is on the day", () => {
    const made = daysAgo(400);
    expect(
      isUnused(
        { createdAt: made, lastUsedAt: daysAgo(UNUSED_AFTER_DAYS - 1) },
        NOW,
      ),
    ).toBe(false);
    expect(
      isUnused(
        { createdAt: made, lastUsedAt: daysAgo(UNUSED_AFTER_DAYS) },
        NOW,
      ),
    ).toBe(true);
  });

  it("counts a never used identity from the day it was made", () => {
    expect(isUnused({ createdAt: daysAgo(3), lastUsedAt: null }, NOW)).toBe(
      false,
    );
    expect(isUnused({ createdAt: daysAgo(91), lastUsedAt: null }, NOW)).toBe(
      true,
    );
  });

  it("does not call out an identity whose date cannot be read", () => {
    expect(isUnused({ createdAt: "not a date", lastUsedAt: null }, NOW)).toBe(
      false,
    );
  });
});

describe("authKeyLines", () => {
  const KEY = "oc_auth_abcdefghijkl_secret";

  it("names the hosted API beside the key", () => {
    expect(authKeyLines(KEY, "https://api.onecli.sh")).toEqual({
      variables: `export ONECLI_API_HOST=https://api.onecli.sh ONECLI_AUTH_KEY=${KEY}`,
      command: "onecli run -- claude",
    });
  });

  it("names a self-hosted API by its scheme and host, with no path", () => {
    expect(
      authKeyLines(KEY, "http://onecli.internal:10254/api/").variables,
    ).toBe(
      `export ONECLI_API_HOST=http://onecli.internal:10254 ONECLI_AUTH_KEY=${KEY}`,
    );
  });

  it("keeps the key out of the command", () => {
    expect(authKeyLines(KEY, "https://api.onecli.sh").command).not.toContain(
      KEY,
    );
  });
});

describe("each refusal's sentence", () => {
  it.each([
    [createIdentityProblem, 422, true],
    [createIdentityProblem, 409, true],
    [createIdentityProblem, 403, false],
    [createAuthKeyProblem, 422, true],
    [createAuthKeyProblem, 409, true],
    [createAuthKeyProblem, 403, false],
    [createAuthKeyProblem, 404, false],
    [revokeAuthKeyProblem, 404, false],
    [revokeAuthKeyProblem, 403, false],
  ] as const)(
    "%o on %i is our own words, with no request id",
    (problemOf, status, aboutName) => {
      const problem = problemOf(refusal(status));
      expect(problem.message).not.toContain("the API's own words");
      expect(problem.aboutName).toBe(aboutName);
      expect(problem.requestId).toBeNull();
    },
  );

  it("a name that is taken says where it is taken", () => {
    expect(createIdentityProblem(refusal(409)).message).toBe(
      "This vault already has an identity with this name.",
    );
    expect(createAuthKeyProblem(refusal(409)).message).toBe(
      "This identity already has an auth key with this name.",
    );
  });

  it.each([createIdentityProblem, createAuthKeyProblem, revokeAuthKeyProblem])(
    "%o on a failure it cannot explain gives the request id to quote",
    (problemOf) => {
      expect(problemOf(refusal(500)).requestId).toBe("req-7");
      expect(problemOf(new Error("offline")).requestId).toBeNull();
    },
  );

  it("a server with no pepper says who to ask, with the request id", () => {
    const problem = createAuthKeyProblem(refusal(503));
    expect(problem.message).toContain("not set up to make keys");
    expect(problem.requestId).toBe("req-7");
  });
});

describe("an identity's own words", () => {
  it("counts auth keys and live sessions in the singular and the plural", () => {
    expect(authKeyCountLabel(1)).toBe("1 auth key");
    expect(authKeyCountLabel(0)).toBe("0 auth keys");
    expect(liveSessionCountLabel(1)).toBe("1 live session");
    expect(liveSessionCountLabel(1200)).toBe(
      `${(1200).toLocaleString()} live sessions`,
    );
  });

  it("says who made it, and with which key when one did", () => {
    expect(
      madeByLabel({ createdBy: { person: "Dana Levi", keyName: null } }),
    ).toBe("Dana Levi");
    expect(
      madeByLabel({ createdBy: { person: "Dana Levi", keyName: "ci-deploy" } }),
    ).toBe("Dana Levi, with the key ci-deploy");
    expect(madeByLabel({ createdBy: { person: null, keyName: null } })).toBe(
      "A removed account",
    );
  });

  it("says what a pause stops, with the sessions only when there are some", () => {
    expect(pauseSentence({ kind: "vault", liveSessionCount: 0 })).toBe(
      "Its auth keys are refused until it is turned on again.",
    );
    expect(pauseSentence({ kind: "vault", liveSessionCount: 1 })).toBe(
      "Its auth keys are refused, and its 1 live session is paused until it is turned on again.",
    );
    expect(pauseSentence({ kind: "computer", liveSessionCount: 3 })).toBe(
      "Its auth keys are refused, and its 3 live sessions are paused until it is turned on again.",
    );
  });

  it("says a deleted identity is gone for good, and a removed computer comes back with the next login", () => {
    expect(deleteSentence({ kind: "vault", liveSessionCount: 0 })).toBe(
      "Its auth keys stop working. This cannot be undone.",
    );
    expect(deleteSentence({ kind: "vault", liveSessionCount: 1 })).toBe(
      "Its 1 live session ends, and its auth keys stop working. This cannot be undone.",
    );
    expect(deleteSentence({ kind: "computer", liveSessionCount: 0 })).toBe(
      "Its auth keys stop working. The next onecli login on that computer makes it again.",
    );
  });

  it("checks a name and a description before anything is sent", () => {
    expect(identityNameProblem("  ")).toBe("Give it a name.");
    expect(identityNameProblem("a".repeat(65))).toBe(
      "Use at most 64 characters.",
    );
    expect(identityNameProblem(" ci-runner ")).toBeNull();
    expect(identityDescriptionProblem("")).toBeNull();
    expect(identityDescriptionProblem("a".repeat(201))).toBe(
      "Use at most 200 characters.",
    );
  });

  it("says a refused change or delete in the words of what it is", () => {
    const vault = { kind: "vault" } as const;
    const computer = { kind: "computer" } as const;
    expect(changeIdentityProblem(refusal(409), vault)).toMatchObject({
      message: "Another identity already has this name.",
      aboutName: true,
      requestId: null,
    });
    expect(changeIdentityProblem(refusal(403), computer).message).toBe(
      "You do not have permission to change this computer.",
    );
    expect(changeIdentityProblem(refusal(404), vault).message).toBe(
      "This identity is no longer here.",
    );
    expect(changeIdentityProblem(refusal(500), vault)).toMatchObject({
      message: "Could not change the identity. Nothing changed. Try again.",
      requestId: "req-7",
    });
    expect(deleteIdentityProblem(refusal(404), computer).message).toBe(
      "This computer is already gone. Close this and it will go.",
    );
    expect(deleteIdentityProblem(new Error("offline"), vault)).toMatchObject({
      message: "Could not remove the identity. It still works. Try again.",
      requestId: null,
    });
  });
});

describe("identitySessionsWords", () => {
  const none = (identity: { paused: boolean; authKeyCount: number }) =>
    identitySessionsWords(identity).noneLive.description;

  it("says what can start an agent session, by the identity's state", () => {
    expect(none({ paused: false, authKeyCount: 1 })).toBe(
      "This identity has no agent session running. Whatever holds one of its auth keys can start one.",
    );
    expect(none({ paused: true, authKeyCount: 1 })).toBe(
      "This identity has no agent session running. It is paused, so its auth keys start nothing until it is turned on.",
    );
    expect(none({ paused: false, authKeyCount: 0 })).toBe(
      "This identity has no agent session running. It has no working auth key, so nothing can start one.",
    );
  });

  it("says agent session in a search that found nothing, and in a failed read", () => {
    const words = identitySessionsWords({ paused: false, authKeyCount: 1 });
    expect(words.noMatch("ended", "nightly")).toBe(
      "This identity started no ended agent session with “nightly” in its name.",
    );
    expect(words.loadFailed).toBe(
      "Could not load this identity's agent sessions",
    );
  });
});
