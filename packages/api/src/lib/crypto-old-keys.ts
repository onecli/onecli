import { localKeyId } from "./ciphertext-v2";

/**
 * `SECRET_ENCRYPTION_KEYS_OLD`: local keys a v2 value may still name while
 * a key is rotated. New values are always sealed under
 * `SECRET_ENCRYPTION_KEY`. An old key only opens a v2 value whose id names
 * it, and never opens a 3-part value (that format has no id, so it opens
 * with the current key only, and is never tried against old keys).
 *
 * The gateway reads the same setting by the same rule
 * (`apps/gateway/crates/crypto/src/old_keys.rs`), and both refuse the same
 * settings with the same words. A refusal names the setting and the
 * entry's place, never a value: an entry is a key.
 */
export const OLD_KEYS_SETTING = "SECRET_ENCRYPTION_KEYS_OLD";

const KEY_LENGTH = 32;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** An old key: its v2 id and its 32 bytes. */
export interface OldKey {
  readonly id: string;
  readonly key: Buffer;
}

/** `1st`, `2nd`, `3rd`, `4th`, ... `11th`, `12th`, `13th`, `21st`. */
const ordinal = (n: number): string => {
  const tens = n % 100;
  const ones = n % 10;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  if (ones === 1) return `${n}st`;
  if (ones === 2) return `${n}nd`;
  if (ones === 3) return `${n}rd`;
  return `${n}th`;
};

const notAKey = (at: number): Error =>
  new Error(
    `${OLD_KEYS_SETTING}: the ${ordinal(at)} entry is not a base64 key of ` +
      "32 bytes. Entries are separated by commas.",
  );

/**
 * Strict base64 of exactly 32 bytes, as Rust's standard engine reads it
 * (Node's `Buffer.from` skips bad characters, so it is checked first).
 */
const decodeKey = (entry: string): Buffer | null => {
  if (entry.length % 4 !== 0 || !BASE64.test(entry)) return null;
  const bytes = Buffer.from(entry, "base64");
  if (bytes.toString("base64") !== entry) return null;
  return bytes.length === KEY_LENGTH ? bytes : null;
};

/**
 * Parse the setting against the current key. Unset or blank is no old
 * keys. Entries are comma separated, and blanks around an entry are
 * trimmed. `current` is `null` when `SECRET_ENCRYPTION_KEY` is not set.
 */
export const parseOldKeys = (
  raw: string | undefined,
  current: Buffer | null,
): OldKey[] => {
  const setting = (raw ?? "").trim();
  if (setting === "") return [];
  if (!current) {
    throw new Error(
      `${OLD_KEYS_SETTING} is set, but SECRET_ENCRYPTION_KEY is not. Old keys ` +
        "only open values next to a current key: set SECRET_ENCRYPTION_KEY, " +
        `or unset ${OLD_KEYS_SETTING}.`,
    );
  }
  const currentId = localKeyId(current);
  const keys: OldKey[] = [];
  setting.split(",").forEach((entry, index) => {
    const at = index + 1;
    const key = decodeKey(entry.trim());
    if (!key) throw notAKey(at);
    const id = localKeyId(key);
    if (id === currentId) {
      throw new Error(
        `${OLD_KEYS_SETTING}: the ${ordinal(at)} entry is the same as ` +
          "SECRET_ENCRYPTION_KEY. List only keys that were current before.",
      );
    }
    const first = keys.findIndex((k) => k.id === id);
    if (first !== -1) {
      throw new Error(
        `${OLD_KEYS_SETTING}: the ${ordinal(at)} entry repeats the ` +
          `${ordinal(first + 1)} entry. List each old key once.`,
      );
    }
    keys.push({ id, key });
  });
  return keys;
};
