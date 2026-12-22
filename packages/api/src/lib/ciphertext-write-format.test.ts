import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  parseWriteFormat,
  WRITE_FORMAT_SETTING,
} from "./ciphertext-write-format";
import {
  isVersioned,
  localKeyId,
  openSealed,
  parseV2,
  type CiphertextOwner,
} from "./ciphertext-v2";
import { TEST_OWNER } from "../testing/ciphertext-owner";

/**
 * The write format setting, and the local writer under each value of it.
 * The Rust twin is `apps/gateway/crates/crypto/src/write_format.rs` plus the
 * writer tests in `v2_tests.rs`. Both read `ciphertext-v2.fixture.json`.
 */

interface Fixture {
  readonly keyB64: string;
  readonly keyId: string;
  readonly cases: readonly {
    readonly name: string;
    readonly plaintext: string;
    readonly owner: CiphertextOwner;
    readonly expected: string;
  }[];
  readonly wrongOwnerCase: number;
  readonly wrongOwners: readonly { readonly owner: CiphertextOwner }[];
  readonly legacyThreePart: {
    readonly value: string;
    readonly plaintext: string;
  };
}

const isFixture = (value: unknown): value is Fixture =>
  typeof value === "object" &&
  value !== null &&
  "keyB64" in value &&
  "cases" in value &&
  Array.isArray(value.cases);

const loadFixture = (): Fixture => {
  const parsed: unknown = JSON.parse(
    readFileSync(
      join(import.meta.dirname, "ciphertext-v2.fixture.json"),
      "utf8",
    ),
  );
  if (!isFixture(parsed)) throw new Error("bad ciphertext-v2 fixture");
  return parsed;
};

const fixture = loadFixture();
const key = Buffer.from(fixture.keyB64, "base64");

/** The settings a deployment may run with, and the format each one writes. */
const SETTINGS = [
  { set: undefined, writes: "v2" },
  { set: "", writes: "v2" },
  { set: "v2", writes: "v2" },
  { set: "v1", writes: "v1" },
] as const;

const label = (set: string | undefined): string =>
  set === undefined ? "unset" : `"${set}"`;

/** Load the local service fresh, as a process started with this setting. */
const serviceWith = async (set: string | undefined) => {
  vi.resetModules();
  vi.stubEnv("SECRET_ENCRYPTION_KEY", fixture.keyB64);
  if (set === undefined) vi.stubEnv(WRITE_FORMAT_SETTING, undefined);
  else vi.stubEnv(WRITE_FORMAT_SETTING, set);
  return import("./crypto");
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("parseWriteFormat", () => {
  it("defaults to v2 when unset or blank", () => {
    expect(parseWriteFormat(undefined)).toBe("v2");
    expect(parseWriteFormat("")).toBe("v2");
    expect(parseWriteFormat("  ")).toBe("v2");
  });

  it("reads the two values, ignoring space around them", () => {
    expect(parseWriteFormat("v2")).toBe("v2");
    expect(parseWriteFormat("v1")).toBe("v1");
    expect(parseWriteFormat(" v1 ")).toBe("v1");
  });

  it("refuses anything else, the same values Rust refuses", () => {
    // Mirrors `anything_else_is_refused_and_never_shown` in write_format.rs.
    for (const bad of [
      "V2",
      "V1",
      "2",
      "1",
      "v3",
      "old",
      "new",
      "true",
      "v1,v2",
    ]) {
      expect(() => parseWriteFormat(bad), bad).toThrow(
        `${WRITE_FORMAT_SETTING} must be "v2" or "v1"`,
      );
    }
  });

  it("never shows what was set", () => {
    // Built here, so the file holds no key-shaped literal.
    const secretLooking = ["sk", "pasted-by-mistake", "0123456789"].join("-");
    let message = "";
    try {
      parseWriteFormat(secretLooking);
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toContain(WRITE_FORMAT_SETTING);
    expect(message).not.toContain(secretLooking);
  });
});

describe("the local writer under each setting", () => {
  for (const { set, writes } of SETTINGS) {
    describe(`${WRITE_FORMAT_SETTING} ${label(set)}`, () => {
      let crypto: Awaited<ReturnType<typeof serviceWith>>;
      beforeEach(async () => {
        crypto = await serviceWith(set);
      });

      it(`writes ${writes}`, async () => {
        const sealed = await crypto.cryptoService.encrypt("x", TEST_OWNER);
        if (writes === "v2") {
          expect(isVersioned(sealed)).toBe(true);
          expect(sealed).not.toContain(":");
          const { keyId, body } = parseV2(sealed);
          expect(keyId).toBe(fixture.keyId);
          expect(keyId).toBe(localKeyId(key));
          // iv (12) + one byte of ciphertext + tag (16).
          expect(body).toHaveLength(12 + 1 + 16);
        } else {
          expect(isVersioned(sealed)).toBe(false);
          expect(sealed.split(":")).toHaveLength(3);
        }
        expect(await crypto.cryptoService.decrypt(sealed, TEST_OWNER)).toBe(
          "x",
        );
      });

      it(
        writes === "v2"
          ? "binds the value to its owner, each field alone"
          : "writes a value that opens for any owner, as the old format does",
        async () => {
          const sealed = await crypto.cryptoService.encrypt("x", TEST_OWNER);
          const others: CiphertextOwner[] = [
            { ...TEST_OWNER, orgId: "other" },
            { ...TEST_OWNER, table: "other" },
            { ...TEST_OWNER, rowId: "other" },
            { ...TEST_OWNER, column: "other" },
          ];
          for (const other of others) {
            const opened = crypto.cryptoService.decrypt(sealed, other);
            if (writes === "v2") {
              await expect(opened).rejects.toThrow(
                /unable to authenticate data/,
              );
            } else {
              expect(await opened).toBe("x");
            }
          }
        },
      );

      it("reads a value of each format, whatever it writes", async () => {
        for (const c of fixture.cases) {
          expect(await crypto.cryptoService.decrypt(c.expected, c.owner)).toBe(
            c.plaintext,
          );
          expect(await crypto.openStored(c.expected, c.owner)).toBe(
            c.plaintext,
          );
        }
        const legacy = fixture.legacyThreePart;
        expect(
          await crypto.cryptoService.decrypt(legacy.value, TEST_OWNER),
        ).toBe(legacy.plaintext);
        expect(await crypto.openStored(legacy.value, TEST_OWNER)).toBe(
          legacy.plaintext,
        );
      });

      it("still refuses a v2 value for the wrong owner", async () => {
        const target = fixture.cases[fixture.wrongOwnerCase];
        const wrong = fixture.wrongOwners[0];
        if (!target || !wrong) throw new Error("fixture is missing cases");
        await expect(
          crypto.cryptoService.decrypt(target.expected, wrong.owner),
        ).rejects.toThrow(/unable to authenticate data/);
      });

      it("refuses a malformed owner before sealing", async () => {
        for (const owner of [
          { ...TEST_OWNER, orgId: "" },
          { ...TEST_OWNER, rowId: "r|x" },
        ]) {
          await expect(
            crypto.cryptoService.encrypt("x", owner),
          ).rejects.toThrow("invalid ciphertext owner");
        }
      });
    });
  }

  it("a value written under one setting opens under the other", async () => {
    const sealed: string[] = [];
    for (const set of ["v2", "v1"]) {
      const writer = await serviceWith(set);
      sealed.push(await writer.cryptoService.encrypt("fresh", TEST_OWNER));
    }
    for (const set of ["v2", "v1"]) {
      const reader = await serviceWith(set);
      for (const value of sealed) {
        expect(await reader.cryptoService.decrypt(value, TEST_OWNER)).toBe(
          "fresh",
        );
      }
    }
  });
});

describe("a v2 write", () => {
  it("opens through the pinned reader, for every fixture case", async () => {
    // What the writer makes, the same `openSealed` the fixture cases go
    // through opens: a v2 write is the fixture's format, not merely
    // something this service can read back.
    const { cryptoService } = await serviceWith(undefined);
    for (const c of fixture.cases) {
      const sealed = await cryptoService.encrypt(c.plaintext, c.owner);
      const { keyId, body } = parseV2(sealed);
      expect(keyId, c.name).toBe(fixture.keyId);
      expect(openSealed(key, keyId, body, c.owner), c.name).toBe(c.plaintext);
    }
  });

  it("uses a fresh IV, so equal values do not seal alike", async () => {
    const { cryptoService } = await serviceWith(undefined);
    const a = await cryptoService.encrypt("x", TEST_OWNER);
    const b = await cryptoService.encrypt("x", TEST_OWNER);
    expect(a).not.toBe(b);
    const iv = (stored: string) =>
      parseV2(stored).body.subarray(0, 12).toString("hex");
    expect(iv(a)).not.toBe(iv(b));
  });

  it("never holds the plain value", async () => {
    const { cryptoService } = await serviceWith(undefined);
    const plain = "sk-live-plain-value-0123456789";
    const sealed = await cryptoService.encrypt(plain, TEST_OWNER);
    expect(sealed).not.toContain(plain);
    expect(parseV2(sealed).body.toString("latin1")).not.toContain(plain);
  });
});

describe("a bad setting", () => {
  it("refuses every write and the start check, and still never guesses", async () => {
    const crypto = await serviceWith("V2");
    await expect(crypto.cryptoService.encrypt("x", TEST_OWNER)).rejects.toThrow(
      `${WRITE_FORMAT_SETTING} must be "v2" or "v1"`,
    );
    // Refused again on the next call: the bad value is not cached as a format.
    await expect(crypto.cryptoService.encrypt("x", TEST_OWNER)).rejects.toThrow(
      `${WRITE_FORMAT_SETTING} must be "v2" or "v1"`,
    );
    const { assertWriteFormat } = await import("./ciphertext-write-format");
    expect(() => assertWriteFormat()).toThrow(
      `${WRITE_FORMAT_SETTING} must be "v2" or "v1"`,
    );
  });
});
