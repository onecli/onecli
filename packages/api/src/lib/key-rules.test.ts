import { describe, expect, it, vi } from "vitest";

// The error class is the real one's shape: a code and what the refused
// index covers.
vi.mock("@onecli/db", () => {
  class PrismaClientKnownRequestError extends Error {
    code: string;
    meta?: Record<string, unknown>;
    constructor(
      message: string,
      options: { code: string; meta?: Record<string, unknown> },
    ) {
      super(message);
      this.code = options.code;
      this.meta = options.meta;
    }
  }
  return { Prisma: { PrismaClientKnownRequestError } };
});

import { Prisma } from "@onecli/db";
import { isNameTaken, keyEndsAt, keyExpiry } from "./key-rules";

const refused = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError(code, {
    code,
    clientVersion: "test",
    meta,
  });

const NOW = new Date("2026-12-09T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;

describe("when a key ends", () => {
  it("in the days asked, or 90 when none are", () => {
    expect(keyEndsAt(1, NOW)).toEqual(new Date(NOW.getTime() + DAY));
    expect(keyEndsAt(undefined, NOW)).toEqual(
      new Date(NOW.getTime() + 90 * DAY),
    );
  });

  it("never, only for a key that may never end and says so with null", () => {
    expect(keyExpiry(null, NOW)).toBeNull();
    expect(keyExpiry(7, NOW)).toEqual(keyEndsAt(7, NOW));
    expect(keyExpiry(undefined, NOW)).toEqual(keyEndsAt(undefined, NOW));
  });
});

describe("a name a live row already holds", () => {
  it.each([
    ["the columns of an index", ["identity_id", "name"]],
    ["a partial index, by its own name", "identities_vault_id_name_live_key"],
    ["an index on the name alone", "name"],
  ])("is read from %s", (_, target) => {
    expect(isNameTaken(refused("P2002", { target }))).toBe(true);
  });

  it.each([
    ["another unique column", refused("P2002", { target: ["token_id"] })],
    // A column that only holds the word: not the name.
    ["a column like username", refused("P2002", { target: ["username"] })],
    [
      "an index like username",
      refused("P2002", { target: "users_username_key" }),
    ],
    // The word in a value of the row, not in the index.
    ["the word outside the target", refused("P2002", { modelName: "name" })],
    ["no target at all", refused("P2002")],
    ["another refusal", refused("P2003", { target: ["name"] })],
    ["an error that is not the database's", new Error("name")],
    ["nothing", null],
  ])("is not read from %s", (_, err) => {
    expect(isNameTaken(err)).toBe(false);
  });
});
