import { describe, expect, it } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import {
  UNUSED_AFTER_DAYS,
  activeSessionCountLabel,
  authKeyCountLabel,
  authKeyLines,
  authKeyStopped,
  changeMachineProblem,
  connectedByLabel,
  connectorLabel,
  createAuthKeyProblem,
  createMachineProblem,
  deleteMachineProblem,
  deleteSentence,
  machineDescriptionProblem,
  machineNameProblem,
  machineSessionsWords,
  isUnused,
  pauseSentence,
  revokeAuthKeyProblem,
} from "./machine-words";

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

  it("counts a never used machine from the day it was made", () => {
    expect(isUnused({ createdAt: daysAgo(3), lastUsedAt: null }, NOW)).toBe(
      false,
    );
    expect(isUnused({ createdAt: daysAgo(91), lastUsedAt: null }, NOW)).toBe(
      true,
    );
  });

  it("does not call out a machine whose date cannot be read", () => {
    expect(isUnused({ createdAt: "not a date", lastUsedAt: null }, NOW)).toBe(
      false,
    );
  });
});

describe("authKeyStopped", () => {
  const made = daysAgo(400);

  it("stops a key with no end once it went unused too long, as the API does", () => {
    const unused = (days: number) => ({
      expiresAt: null,
      createdAt: made,
      lastUsedAt: daysAgo(days),
    });
    expect(authKeyStopped(unused(UNUSED_AFTER_DAYS - 1), NOW)).toBe(false);
    expect(authKeyStopped(unused(UNUSED_AFTER_DAYS), NOW)).toBe(true);
  });

  it("stops a key with an end at its end, however recently it was used", () => {
    const used = { createdAt: made, lastUsedAt: daysAgo(0) };
    expect(authKeyStopped({ ...used, expiresAt: daysAgo(1) }, NOW)).toBe(true);
    expect(authKeyStopped({ ...used, expiresAt: daysAgo(-1) }, NOW)).toBe(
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
    [createMachineProblem, 422, true],
    [createMachineProblem, 409, true],
    [createMachineProblem, 403, false],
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
    expect(createMachineProblem(refusal(409)).message).toBe(
      "This vault already has a machine with this name.",
    );
    expect(createAuthKeyProblem(refusal(409)).message).toBe(
      "This machine already has an auth key with this name.",
    );
  });

  it.each([createMachineProblem, createAuthKeyProblem, revokeAuthKeyProblem])(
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

describe("a machine's own words", () => {
  it("counts auth keys and active sessions in the singular and the plural", () => {
    expect(authKeyCountLabel(1)).toBe("1 auth key");
    expect(authKeyCountLabel(0)).toBe("0 auth keys");
    expect(activeSessionCountLabel(1)).toBe("1 active session");
    expect(activeSessionCountLabel(1200)).toBe(
      `${(1200).toLocaleString()} active sessions`,
    );
  });

  it("says who connected it, with which key, and that they left", () => {
    const by = (person: string | null, keyName: string | null, left = false) =>
      connectedByLabel({ createdBy: { person, keyName, left } });
    expect(by("Dana Levi", null)).toBe("Connected by Dana Levi");
    expect(by("Dana Levi", null, true)).toBe("Connected by Dana Levi (left)");
    expect(by("Dana Levi", "ci-deploy")).toBe(
      "Connected by Dana Levi, with the key ci-deploy",
    );
    expect(by(null, null, true)).toBe("Connected by a removed account");
    // Under a "Connected by" heading, the name alone.
    expect(
      connectorLabel({
        createdBy: { person: "Dana Levi", keyName: null, left: true },
      }),
    ).toBe("Dana Levi (left)");
    expect(
      connectorLabel({
        createdBy: { person: null, keyName: null, left: true },
      }),
    ).toBe("A removed account");
  });

  it("says what a pause stops, with the sessions only when there are some", () => {
    expect(pauseSentence({ liveSessionCount: 0 })).toBe(
      "Its auth keys are refused until it is turned on again.",
    );
    expect(pauseSentence({ liveSessionCount: 1 })).toBe(
      "Its auth keys are refused, and its 1 active session is paused until it is turned on again.",
    );
    expect(pauseSentence({ liveSessionCount: 3 })).toBe(
      "Its auth keys are refused, and its 3 active sessions are paused until it is turned on again.",
    );
  });

  it("says a deleted machine is gone for good", () => {
    expect(deleteSentence({ liveSessionCount: 0 })).toBe(
      "Its auth keys stop working. This cannot be undone.",
    );
    expect(deleteSentence({ liveSessionCount: 1 })).toBe(
      "Its 1 active session ends, and its auth keys stop working. This cannot be undone.",
    );
  });

  it("checks a name and a description before anything is sent", () => {
    expect(machineNameProblem("  ")).toBe("Give it a name.");
    expect(machineNameProblem("a".repeat(65))).toBe(
      "Use at most 64 characters.",
    );
    expect(machineNameProblem(" ci-runner ")).toBeNull();
    expect(machineDescriptionProblem("")).toBeNull();
    expect(machineDescriptionProblem("a".repeat(201))).toBe(
      "Use at most 200 characters.",
    );
  });

  it("says a refused change or delete in our own words", () => {
    expect(changeMachineProblem(refusal(409))).toMatchObject({
      message: "Another machine already has this name.",
      aboutName: true,
      requestId: null,
    });
    expect(changeMachineProblem(refusal(403)).message).toBe(
      "You do not have permission to change this machine.",
    );
    expect(changeMachineProblem(refusal(404)).message).toBe(
      "This machine is no longer here.",
    );
    expect(changeMachineProblem(refusal(500))).toMatchObject({
      message: "Could not change the machine. Nothing changed. Try again.",
      requestId: "req-7",
    });
    expect(deleteMachineProblem(refusal(404)).message).toBe(
      "This machine is already gone. Close this and it will go.",
    );
    expect(deleteMachineProblem(new Error("offline"))).toMatchObject({
      message: "Could not delete the machine. It still works. Try again.",
      requestId: null,
    });
  });
});

describe("machineSessionsWords", () => {
  const none = (identity: { paused: boolean; authKeyCount: number }) =>
    machineSessionsWords(identity).none("live").description;

  it("says what can start an agent session, by the machine's state", () => {
    expect(none({ paused: false, authKeyCount: 1 })).toBe(
      "This machine has no agent session running. Whatever holds one of its auth keys can start one.",
    );
    expect(none({ paused: true, authKeyCount: 1 })).toBe(
      "This machine has no agent session running. It is paused, so its auth keys start nothing until it is turned on.",
    );
    expect(none({ paused: false, authKeyCount: 0 })).toBe(
      "This machine has no agent session running. It has no working auth key, so nothing can start one.",
    );
  });

  it("says agent session in a search that found nothing, and in a failed read", () => {
    const words = machineSessionsWords({ paused: false, authKeyCount: 1 });
    expect(words.noMatch("all", "nightly")).toBe(
      "This machine started no agent session with “nightly” in its name.",
    );
    expect(words.noMatch("live", "nightly")).toBe(
      "This machine started no active agent session with “nightly” in its name.",
    );
    expect(words.none("all").title).toBe("No agent sessions yet");
    expect(words.loadFailed).toBe(
      "Could not load this machine's agent sessions",
    );
  });
});
