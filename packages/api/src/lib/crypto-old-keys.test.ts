import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { localKeyId, openSealed, parseV2 } from "./ciphertext-v2";
import { parseOldKeys } from "./crypto-old-keys";

/**
 * The TS half of the old keys contract. The Rust twin
 * (`apps/gateway/crates/crypto/src/old_keys_tests.rs`) reads the same
 * `oldKeys` block of `ciphertext-v2.fixture.json`.
 */

interface OldKeysBlock {
  readonly keyB64: string;
  readonly keyId: string;
  readonly sealed: { readonly case: number; readonly expected: string };
  readonly accepted: readonly {
    readonly setting: string;
    readonly ids: readonly string[];
  }[];
  readonly refused: readonly {
    readonly setting: string;
    readonly current: boolean;
    readonly error: string;
  }[];
}

interface Fixture {
  readonly keyB64: string;
  readonly cases: readonly {
    readonly plaintext: string;
    readonly owner: {
      readonly orgId: string;
      readonly table: string;
      readonly rowId: string;
      readonly column: string;
    };
  }[];
  readonly oldKeys: OldKeysBlock;
}

const isFixture = (value: unknown): value is Fixture =>
  typeof value === "object" &&
  value !== null &&
  "oldKeys" in value &&
  "keyB64" in value;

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
const current = Buffer.from(fixture.keyB64, "base64");
const block = fixture.oldKeys;

const refusalOf = (setting: string, withCurrent: boolean): string => {
  try {
    parseOldKeys(setting, withCurrent ? current : null);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
  throw new Error("expected a refusal");
};

/**
 * Every form a configured key could leak in: base64 and hex of the current
 * key, the old key, and every entry of each refused setting.
 */
const keyForms = (): string[] => {
  const keys = [fixture.keyB64, block.keyB64];
  for (const r of block.refused) {
    keys.push(...r.setting.split(",").map((e) => e.trim()));
  }
  return keys
    .filter((k) => k !== "")
    .flatMap((k) => [k, Buffer.from(k, "base64").toString("hex")])
    .filter((form) => form !== "");
};

const leaks = (message: string, forms: readonly string[]): boolean =>
  forms.some((form) => message.includes(form));

describe("SECRET_ENCRYPTION_KEYS_OLD", () => {
  it("names the old key by its hash", () => {
    expect(localKeyId(Buffer.from(block.keyB64, "base64"))).toBe(block.keyId);
  });

  for (const a of block.accepted) {
    it(`accepts ${JSON.stringify(a.setting.slice(0, 8))}.. as Rust does`, () => {
      expect(parseOldKeys(a.setting, current).map((k) => k.id)).toEqual(a.ids);
    });
  }

  for (const [i, r] of block.refused.entries()) {
    it(`refuses setting ${i + 1} with the same words as Rust`, () => {
      expect(refusalOf(r.setting, r.current)).toBe(r.error);
    });
  }

  it("holds no key in any refusal, in base64 or hex", () => {
    const forms = keyForms();
    const hits = block.refused.filter((r) =>
      leaks(refusalOf(r.setting, r.current), forms),
    );
    expect(hits).toHaveLength(0);
  });

  it("finds a key when a message holds one (the control of the leak check)", () => {
    const forms = keyForms();
    const hex = Buffer.from(block.keyB64, "base64").toString("hex");
    expect(leaks(`bad entry ${block.keyB64}`, forms)).toBe(true);
    expect(leaks(`bad entry ${hex}`, forms)).toBe(true);
  });

  it("opens the value under the old key with the key its id names", () => {
    const c = fixture.cases[block.sealed.case];
    if (!c) throw new Error("fixture has no sealed case");
    const [old] = parseOldKeys(block.keyB64, current);
    if (!old) throw new Error("no old key");
    const { keyId, body } = parseV2(block.sealed.expected);
    expect(keyId).toBe(old.id);
    expect(openSealed(old.key, keyId, body, c.owner)).toBe(c.plaintext);
  });
});
