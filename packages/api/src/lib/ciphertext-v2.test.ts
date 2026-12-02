import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  checkOwner,
  isVersioned,
  localKeyId,
  openSealed,
  ownerAad,
  parseV2,
  type CiphertextOwner,
} from "./ciphertext-v2";
import { sealLocalWithIv } from "../testing/ciphertext-v2-seal";
import { TEST_OWNER } from "../testing/ciphertext-owner";

/**
 * The TS half of the v2 contract. The Rust twin
 * (`apps/gateway/crates/crypto/src/v2_tests.rs`) reads the same fixture.
 */

interface FixtureCase {
  readonly name: string;
  readonly ivHex: string;
  readonly plaintext: string;
  readonly owner: CiphertextOwner;
  readonly expected: string;
}

interface Fixture {
  readonly keyB64: string;
  readonly keyId: string;
  readonly cases: readonly FixtureCase[];
  readonly wrongOwnerCase: number;
  readonly wrongOwners: readonly {
    readonly field: string;
    readonly owner: CiphertextOwner;
  }[];
  readonly legacyThreePart: {
    readonly value: string;
    readonly plaintext: string;
  };
  /** A case sealed as this format first was: the owner, no key id. */
  readonly sealedWithoutKeyId: {
    readonly case: number;
    readonly value: string;
  };
  /** A case whose label is changed to another well-formed id. */
  readonly swappedKeyId: { readonly case: number; readonly toKeyId: string };
  /** The exact additional data for a key id and an owner. */
  readonly additionalData: readonly {
    readonly keyId: string;
    readonly owner: CiphertextOwner;
    readonly expected: string;
  }[];
  /** Crafted inputs: no two may build the same additional data. */
  readonly noTwoInputsAlike: readonly {
    readonly keyId: string;
    readonly owner: CiphertextOwner;
  }[];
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

const openLocal = (stored: string, owner: CiphertextOwner): string => {
  const { keyId, body } = parseV2(stored);
  expect(keyId).toBe(localKeyId(key));
  return openSealed(key, keyId, body, owner);
};

describe("the v2 fixture", () => {
  it("names the key by its hash", () => {
    expect(key).toHaveLength(32);
    expect(localKeyId(key)).toBe(fixture.keyId);
    expect(fixture.keyId).toMatch(/^l[0-9a-f]{8}$/);
  });

  it("covers unicode and the empty string", () => {
    const plains = fixture.cases.map((c) => c.plaintext);
    expect(plains).toContain("");
    expect(plains.some((p) => /[^ -~]/.test(p))).toBe(true);
  });

  for (const c of fixture.cases) {
    it(`seals ${c.name} to the exact string`, () => {
      expect(
        sealLocalWithIv(key, Buffer.from(c.ivHex, "hex"), c.plaintext, c.owner),
      ).toBe(c.expected);
    });

    it(`opens ${c.name} to its plaintext`, () => {
      expect(isVersioned(c.expected)).toBe(true);
      expect(openLocal(c.expected, c.owner)).toBe(c.plaintext);
    });
  }

  for (const w of fixture.wrongOwners) {
    it(`fails with ${w.field} changed alone`, () => {
      const target = fixture.cases[fixture.wrongOwnerCase];
      if (!target) throw new Error("fixture has no wrong-owner case");
      expect(() => openLocal(target.expected, w.owner)).toThrow(
        /unable to authenticate data/,
      );
    });
  }

  it("changes exactly one owner field in each wrong-owner case", () => {
    const base = fixture.cases[fixture.wrongOwnerCase]?.owner;
    if (!base) throw new Error("fixture has no wrong-owner case");
    const fields = ["orgId", "table", "rowId", "column"] as const;
    expect(fixture.wrongOwners.map((w) => w.field).sort()).toEqual(
      [...fields].sort(),
    );
    for (const w of fixture.wrongOwners) {
      const changed = fields.filter((f) => w.owner[f] !== base[f]);
      expect(changed).toEqual([w.field]);
    }
  });
});

describe("parseV2", () => {
  it("names an unknown version, never the value", () => {
    expect(() => parseV2("v3.l00000000.c2VjcmV0")).toThrow(
      "unsupported ciphertext version v3",
    );
  });

  it("refuses an old value and a bad shape", () => {
    expect(isVersioned(fixture.legacyThreePart.value)).toBe(false);
    expect(() => parseV2(fixture.legacyThreePart.value)).toThrow(
      "not a versioned ciphertext",
    );
    expect(() => parseV2("v2.l1.a.b")).toThrow(/expected v2/);
    expect(() => parseV2("v2.X1.abcd")).toThrow(/bad key id/);
    expect(() => parseV2("v2.l1.ab+/")).toThrow(/body/);
  });

  it("never puts the body in an error", () => {
    const body = "c2VjcmV0LXZhbHVl";
    for (const stored of [`v9.l1.${body}`, `v2.l1.${body}!`, `v2.Q.${body}`]) {
      try {
        parseV2(stored);
      } catch (err) {
        expect(String(err)).not.toContain(body);
      }
    }
  });
});

describe("ownerAad", () => {
  const ok = { orgId: "o", table: "t", rowId: "r", column: "c" };
  it("refuses an empty field or the separator, so owners never collide", () => {
    expect(ownerAad("l1", ok)).toBe(
      "onecli:v2|key=l1|org=o|table=t|row=r|col=c",
    );
    expect(() => checkOwner(ok)).not.toThrow();
    for (const bad of [
      { ...ok, orgId: "" },
      { ...ok, rowId: "r|col=x" },
      { ...ok, column: "" },
    ]) {
      expect(() => ownerAad("l1", bad)).toThrow("invalid ciphertext owner");
      expect(() => checkOwner(bad)).toThrow("invalid ciphertext owner");
    }
  });

  it("builds the exact string for a key id and an owner, as Rust does", () => {
    expect(fixture.additionalData.length).toBeGreaterThan(0);
    for (const c of fixture.additionalData) {
      expect(ownerAad(c.keyId, c.owner), c.keyId).toBe(c.expected);
    }
  });

  it("refuses a key id that could break the string", () => {
    // The separator, the `=` of a field, an upper case letter, a wrong
    // first letter, empty, and too long: none is a key id, so none can
    // reach the string. The same list as the Rust twin.
    for (const bad of [
      "",
      "l",
      "x1",
      "L1",
      "l1|org=o",
      "k1=k2",
      "k 1",
      "k1.",
      "k12345678901234567",
    ]) {
      expect(() => ownerAad(bad, ok), JSON.stringify(bad)).toThrow(
        "invalid v2 ciphertext: bad key id",
      );
    }
  });

  it("never builds one string from two different inputs", () => {
    // Crafted fields that try to look like another input: a `=` or a field
    // name inside a value, and values moved from one field to the next.
    // Every one is a valid input (no `|`), and every string is different.
    expect(fixture.noTwoInputsAlike.length).toBeGreaterThanOrEqual(6);
    const seen = new Map<string, number>();
    for (const [i, input] of fixture.noTwoInputsAlike.entries()) {
      const aad = ownerAad(input.keyId, input.owner);
      // Six parts always (the format name and five fields): the separator
      // is in no field.
      expect(aad.split("|"), `input ${i}`).toHaveLength(6);
      expect(seen.get(aad), `inputs ${seen.get(aad)} and ${i}: ${aad}`).toBe(
        undefined,
      );
      seen.set(aad, i);
    }
  });
});

describe("the key id under the seal", () => {
  it("fails a label swapped to another id, at the open itself", () => {
    // The service's own id compare refuses a changed label first. This
    // goes under it, to the open, with the right key: the seal covers the
    // label, so it fails there too.
    const c = fixture.cases[fixture.swappedKeyId.case];
    if (!c) throw new Error("fixture is missing the swapped case");
    const { keyId, body } = parseV2(c.expected);
    expect(keyId).toBe(fixture.keyId);
    expect(fixture.swappedKeyId.toKeyId).not.toBe(fixture.keyId);
    expect(openSealed(key, keyId, body, c.owner)).toBe(c.plaintext);
    expect(() =>
      openSealed(key, fixture.swappedKeyId.toKeyId, body, c.owner),
    ).toThrow(/unable to authenticate data/);
  });

  it("fails a value sealed without the key id, the first shape of this format", () => {
    const unbound = fixture.sealedWithoutKeyId;
    const c = fixture.cases[unbound.case];
    if (!c) throw new Error("fixture is missing the unbound case");
    expect(unbound.value).not.toBe(c.expected);
    expect(() => openLocal(unbound.value, c.owner)).toThrow(
      /unable to authenticate data/,
    );
  });
});

describe("parseV2 encoding", () => {
  it("refuses a body that is not the canonical encoding, as Rust does", () => {
    // "AB" decodes to one byte only if its stray low bits are dropped.
    expect(() => parseV2("v2.l1.AB")).toThrow(/body/);
    // A length of 1 mod 4 is never valid.
    expect(() => parseV2("v2.l1.AAAAA")).toThrow(/body/);
    expect(parseV2("v2.l1.AA").body).toEqual(Buffer.from([0]));
  });
});

describe("the local service", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("SECRET_ENCRYPTION_KEY", fixture.keyB64);
    vi.stubEnv("SECRET_ENCRYPTION_FORMAT", undefined);
  });

  it("opens v2 with its owner, and the old 3-part form as today", async () => {
    const { openStored, cryptoService } = await import("./crypto");
    for (const c of fixture.cases) {
      expect(await openStored(c.expected, c.owner)).toBe(c.plaintext);
    }
    const legacy = fixture.legacyThreePart;
    const anyOwner = fixture.cases[0]?.owner;
    if (!anyOwner) throw new Error("fixture has no cases");
    expect(await openStored(legacy.value, anyOwner)).toBe(legacy.plaintext);
    expect(await cryptoService.decrypt(legacy.value, anyOwner)).toBe(
      legacy.plaintext,
    );
    for (const c of fixture.cases) {
      expect(await cryptoService.decrypt(c.expected, c.owner)).toBe(
        c.plaintext,
      );
    }
  });

  it("fails a v2 value with a wrong owner or an unknown key id", async () => {
    const { openStored, cryptoService } = await import("./crypto");
    const target = fixture.cases[fixture.wrongOwnerCase];
    const wrong = fixture.wrongOwners[0];
    if (!target || !wrong) throw new Error("fixture is missing cases");
    await expect(openStored(target.expected, wrong.owner)).rejects.toThrow(
      /unable to authenticate data/,
    );
    const otherKey = target.expected.replace(fixture.keyId, "l00000000");
    await expect(openStored(otherKey, target.owner)).rejects.toThrow(
      "unknown ciphertext key id l00000000",
    );
    const envelopeId = target.expected.replace(fixture.keyId, "k1");
    await expect(openStored(envelopeId, target.owner)).rejects.toThrow(
      "unknown ciphertext key id k1",
    );
    // The first shape of this format (no key id under the seal) is refused
    // through the service too.
    const unbound = fixture.sealedWithoutKeyId;
    const unboundCase = fixture.cases[unbound.case];
    if (!unboundCase) throw new Error("fixture is missing the unbound case");
    await expect(openStored(unbound.value, unboundCase.owner)).rejects.toThrow(
      /unable to authenticate data/,
    );
    await expect(
      cryptoService.decrypt(unbound.value, unboundCase.owner),
    ).rejects.toThrow(/unable to authenticate data/);
    await expect(
      cryptoService.decrypt(target.expected, wrong.owner),
    ).rejects.toThrow(/unable to authenticate data/);
  });

  it("refuses a malformed owner on every call, old format too", async () => {
    const { cryptoService } = await import("./crypto");
    const legacy = fixture.legacyThreePart;
    const bad = { orgId: "", table: "t", rowId: "r", column: "c" };
    const piped = { orgId: "o|x", table: "t", rowId: "r", column: "c" };
    for (const owner of [bad, piped]) {
      await expect(cryptoService.encrypt("x", owner)).rejects.toThrow(
        "invalid ciphertext owner",
      );
      await expect(cryptoService.decrypt(legacy.value, owner)).rejects.toThrow(
        "invalid ciphertext owner",
      );
    }
  });

  it("writes v2 by default, bound to its owner", async () => {
    // The writer under each setting: `ciphertext-write-format.test.ts`.
    const { cryptoService } = await import("./crypto");
    const sealed = await cryptoService.encrypt("x", TEST_OWNER);
    expect(isVersioned(sealed)).toBe(true);
    expect(parseV2(sealed).keyId).toBe(fixture.keyId);
    expect(await cryptoService.decrypt(sealed, TEST_OWNER)).toBe("x");
    await expect(
      cryptoService.decrypt(sealed, { ...TEST_OWNER, rowId: "other" }),
    ).rejects.toThrow(/unable to authenticate data/);
  });

  it("says whether it can seal, by its key, and names its key setting", async () => {
    const withKey = (await import("./crypto")).cryptoService;
    expect(withKey.canSeal()).toBe(true);
    expect(withKey.keySetting).toBe("SECRET_ENCRYPTION_KEY");

    // No key, and a key of the wrong length: neither can seal, and the
    // question itself never throws.
    for (const bad of ["", Buffer.alloc(16).toString("base64")]) {
      vi.resetModules();
      vi.stubEnv("SECRET_ENCRYPTION_KEY", bad);
      const { cryptoService } = await import("./crypto");
      expect(cryptoService.canSeal()).toBe(false);
      await expect(cryptoService.encrypt("x", TEST_OWNER)).rejects.toThrow();
    }
  });
});

describe("the test-only seal", () => {
  it("is imported by test files only, anywhere in the repo", () => {
    const root = join(import.meta.dirname, "..", "..", "..", "..");
    const skip = new Set([
      "node_modules",
      "dist",
      ".next",
      "target",
      ".git",
      ".turbo",
    ]);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (skip.has(name)) continue;
        const path = join(dir, name);
        if (statSync(path).isDirectory()) {
          walk(path);
        } else if (
          /\.(ts|tsx|mts)$/.test(name) &&
          !/\.test\.(ts|tsx|mts)$/.test(name) &&
          !path.endsWith(join("testing", "ciphertext-v2-seal.ts")) &&
          readFileSync(path, "utf8").includes("ciphertext-v2-seal")
        ) {
          offenders.push(relative(root, path));
        }
      }
    };
    walk(join(root, "packages"));
    walk(join(root, "apps"));
    expect(offenders).toEqual([]);
  });
});
