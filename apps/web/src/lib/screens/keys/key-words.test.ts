import { describe, expect, it } from "vitest";
import { createdKeySchema, keySchema } from "@onecli/api/lib/openapi/keys";
import { V2ApiError } from "@/lib/api/v2-client";
import { dateLabel } from "@/lib/screens/dates";
import {
  DEFAULT_KEY_EXPIRY,
  DEFAULT_KEY_PERMISSIONS,
  KEY_EXPIRY_OPTIONS,
  KEY_PERMISSION_WORDS,
  createKeyProblem,
  dayOrWords,
  expiresInDays,
  isExpired,
  isKeyExpiryChoice,
  madeByWords,
  revokeKeyProblem,
} from "./key-words";

const refusal = (status: number, issue?: string) =>
  new V2ApiError({
    status,
    code: null,
    message: "the API's own words",
    details: issue ? [{ field: "", issue, message: "m" }] : [],
    requestId: "req-7",
  });

describe("what the keys screen may read", () => {
  // A field that could hold a key must not appear in a read answer. The
  // screen draws every field of `Key`, so a new one would be drawn too.
  it("a listed key has exactly these fields, none of them a key's text", () => {
    expect(Object.keys(keySchema.shape).sort()).toEqual([
      "authKeyCount",
      "createdAt",
      "createdVia",
      "expiresAt",
      "id",
      "lastUsedAt",
      "name",
      "permissions",
    ]);
  });

  it("the create answer adds one field, `key`, and nothing else", () => {
    const extra = Object.keys(createdKeySchema.shape).filter(
      (field) => !(field in keySchema.shape),
    );
    expect(extra).toEqual(["key"]);
  });
});

describe("the choices of a new key", () => {
  it("starts on 90 days, with Manage on and Approve off", () => {
    expect(DEFAULT_KEY_EXPIRY).toBe("90");
    expect(DEFAULT_KEY_PERMISSIONS).toEqual(["manage"]);
  });

  it("offers 30 days, 90 days, one year and no expiry, in that order", () => {
    expect(KEY_EXPIRY_OPTIONS.map((o) => o.label)).toEqual([
      "30 days",
      "90 days",
      "One year",
      "No expiry",
    ]);
  });

  it("turns each choice into what the API takes", () => {
    expect(KEY_EXPIRY_OPTIONS.map((o) => expiresInDays(o.value))).toEqual([
      30,
      90,
      365,
      null,
    ]);
  });

  it("knows a choice from any other text", () => {
    expect(isKeyExpiryChoice("365")).toBe(true);
    expect(isKeyExpiryChoice("none")).toBe(true);
    expect(isKeyExpiryChoice("366")).toBe(false);
    expect(isKeyExpiryChoice("")).toBe(false);
  });

  it("names the two permissions the API has, Manage first", () => {
    expect(KEY_PERMISSION_WORDS.map((w) => [w.value, w.label])).toEqual([
      ["manage", "Manage"],
      ["approve", "Approve"],
    ]);
  });
});

describe("a key's row", () => {
  const NOW = new Date("2026-11-27T00:00:00.000Z").getTime();

  it("is expired from the moment its time is reached", () => {
    expect(isExpired({ expiresAt: "2026-11-26T23:59:59.999Z" }, NOW)).toBe(
      true,
    );
    expect(isExpired({ expiresAt: "2026-11-27T00:00:00.000Z" }, NOW)).toBe(
      true,
    );
    expect(isExpired({ expiresAt: "2026-11-27T00:00:00.001Z" }, NOW)).toBe(
      false,
    );
  });

  it("is never expired with no expiry, or with a date that cannot be read", () => {
    expect(isExpired({ expiresAt: null }, NOW)).toBe(false);
    expect(isExpired({ expiresAt: "not a date" }, NOW)).toBe(false);
  });

  it("shows words where there is no day", () => {
    expect(dayOrWords(null, "Never")).toBe("Never");
    expect(dayOrWords("not a date", "No expiry")).toBe("No expiry");
    // The day as the design writes it, day first, as on every other page.
    expect(dayOrWords("2026-11-01T10:00:00.000Z", "Never")).toBe(
      dateLabel("2026-11-01T10:00:00.000Z"),
    );
    expect(dayOrWords("2026-11-01T10:00:00.000Z", "Never")).toMatch(
      /^1 \S+ 2026$/,
    );
  });

  it("says how a key was made only when the person did not make it here", () => {
    expect(madeByWords({ createdVia: "dashboard" })).toBeNull();
    expect(madeByWords({ createdVia: "api" })).toBeNull();
    expect(madeByWords({ createdVia: "migrated" })).toBe(
      "Made before keys had names",
    );
  });
});

describe("a refused create", () => {
  it("puts a taken name and a bad name under the Name field", () => {
    expect(createKeyProblem(refusal(409))).toEqual({
      message: "You already have a key with this name.",
      aboutName: true,
      requestId: null,
    });
    expect(createKeyProblem(refusal(422)).aboutName).toBe(true);
    expect(createKeyProblem(refusal(400)).aboutName).toBe(true);
  });

  it("says a server cannot make keys, with the request id", () => {
    const problem = createKeyProblem(refusal(503));
    expect(problem.message).toContain("not set up to make keys");
    expect(problem.aboutName).toBe(false);
    expect(problem.requestId).toBe("req-7");
  });

  it("gives the request id for a failure it cannot explain", () => {
    expect(createKeyProblem(refusal(500))).toEqual({
      message: "Could not create the key. Nothing changed. Try again.",
      aboutName: false,
      requestId: "req-7",
    });
    expect(createKeyProblem(new TypeError("Failed to fetch")).requestId).toBe(
      null,
    );
  });

  it("never repeats the API's own message", () => {
    for (const status of [400, 403, 409, 422, 500, 503])
      expect(createKeyProblem(refusal(status)).message).not.toContain(
        "the API's own words",
      );
  });
});

describe("a refused revoke", () => {
  it("says a key that is gone is already revoked", () => {
    expect(revokeKeyProblem(refusal(404)).message).toContain("already revoked");
    expect(revokeKeyProblem(refusal(404)).requestId).toBeNull();
  });

  it("says the key still works when the call failed", () => {
    expect(revokeKeyProblem(refusal(500))).toEqual({
      message: "Could not revoke the key. It still works. Try again.",
      aboutName: false,
      requestId: "req-7",
    });
  });
});
