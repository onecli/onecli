import {
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { CREDENTIAL_PEPPER_SECRET, CREDENTIAL_PEPPER_SECRET_OLD } from "./env";

/**
 * The four credential kinds: a person's managing key, an agent session's
 * token, a machine's auth key and a device's device key. One shape for all:
 *
 *   `<prefix><id>_<secret>`
 *
 * - `id`: 12 characters of lowercase base32. Stored in plain, the lookup key,
 *   safe to log.
 * - `secret`: 32 random bytes in base62, 43 characters.
 *
 * Only an HMAC-SHA256 of the whole token is stored. The HMAC key (the
 * pepper) is derived with HKDF, with a label of its own, from
 * `CREDENTIAL_PEPPER_SECRET`, a secret used for nothing else. It is its own
 * secret so that rotating any other one (the gateway's internal secret, say)
 * never signs out a key. The gateway will derive the same bytes:
 * `credentials-vectors.json` pins it.
 *
 * Rotating the pepper: move the current value into
 * `CREDENTIAL_PEPPER_SECRET_OLD` (a comma-separated list), set a new current
 * value, restart. A key hashed under an old value still verifies, and is
 * rehashed under the current one on its next use. Once no key needs an old
 * value (or after the longest key expiry, 90 days by default), drop it.
 * Losing the current value with no old copy signs out every key.
 *
 * Every value must be at least 32 characters. Without a current value the
 * server cannot hash: every credential check fails closed. An old value alone
 * is not enough, and old values shorter than 32 characters are ignored.
 *
 * Old person keys (`oc_` or `oc_org_` and 64 hex) parse as `legacy`: no id,
 * so they are looked up by the hash of the whole token.
 */

export const CREDENTIAL_PREFIXES = {
  key: "oc_key_",
  agentSession: "oc_agent_",
  // The next two are sent to the API only. The gateway never checks one,
  // so the vectors file it shares with this one has none.
  authKey: "oc_auth_",
  device: "oc_device_",
} as const;

export type CredentialKind = keyof typeof CREDENTIAL_PREFIXES;

const isCredentialKind = (kind: string): kind is CredentialKind =>
  kind in CREDENTIAL_PREFIXES;

export const CREDENTIAL_ID_LENGTH = 12;
export const CREDENTIAL_SECRET_LENGTH = 43;

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
const SECRET_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** The HKDF label: this key hashes credentials only. */
export const CREDENTIAL_PEPPER_LABEL = "onecli/v3/credential-pepper";

/** The shortest pepper secret the server accepts. */
export const CREDENTIAL_PEPPER_MIN_LENGTH = 32;

/** HKDF-SHA256 of the source secret, empty salt, the label as info, 32 bytes. */
export const derivePepper = (source: string): Buffer =>
  Buffer.from(
    hkdfSync("sha256", source, Buffer.alloc(0), CREDENTIAL_PEPPER_LABEL, 32),
  );

/**
 * The one place the pepper's source secret is chosen. Changing where the
 * pepper comes from is a change to this line only.
 */
const pepperSource = (): string => CREDENTIAL_PEPPER_SECRET;

/** Earlier pepper secrets, in the order listed. */
const oldPepperSources = (): string[] =>
  CREDENTIAL_PEPPER_SECRET_OLD.split(",");

const isUsable = (source: string): boolean =>
  source.length >= CREDENTIAL_PEPPER_MIN_LENGTH;

let cachedCandidates: { sources: string; keys: Buffer[] } | undefined;

/**
 * The current pepper first, then one per usable old value, each derived the
 * same way. Empty when the current value is missing or too short.
 */
export const pepperCandidates = (): Buffer[] => {
  const current = pepperSource();
  if (!isUsable(current)) return [];
  const old = [
    ...new Set(
      oldPepperSources()
        .map((v) => v.trim())
        .filter((v) => isUsable(v) && v !== current),
    ),
  ];
  const sources = JSON.stringify([current, ...old]);
  if (cachedCandidates?.sources !== sources) {
    cachedCandidates = { sources, keys: [current, ...old].map(derivePepper) };
  }
  return cachedCandidates.keys;
};

/** The current pepper. Fails closed when its secret is unset or too short. */
const pepper = (): Buffer => {
  const [current] = pepperCandidates();
  if (!current) {
    throw new Error("Credential hashing needs its pepper secret set.");
  }
  return current;
};

/** HMAC-SHA256 of the whole token under a given pepper, lowercase hex. */
export const hashWithPepper = (token: string, key: Buffer): string =>
  createHmac("sha256", key).update(token, "utf8").digest("hex");

/** HMAC-SHA256 of the whole token under the current pepper, lowercase hex. */
export const hashCredential = (token: string): string =>
  hashWithPepper(token, pepper());

/**
 * The token's hash under each pepper, the current one first. For looking a
 * row up by hash while old values are still listed.
 */
export const credentialHashCandidates = (token: string): string[] =>
  pepperCandidates().map((key) => hashWithPepper(token, key));

/** Whether this server can hash credentials (its pepper secret is usable). */
export const canHashCredentials = (): boolean => isUsable(pepperSource());

/**
 * What a route answers when this server cannot hash credentials. Names the
 * setting only, never a value or its length.
 */
export const CREDENTIAL_PEPPER_MISSING_MESSAGE =
  "This server cannot make keys: CREDENTIAL_PEPPER_SECRET is not set, or is shorter than 32 characters. Ask the operator to set it.";

/**
 * The boot check, next to `assertSecretCrypto`. It warns and never refuses
 * to start: a self-host restarted with an older compose file must keep
 * serving, and it fails closed on keys alone. One line, with the fix, and
 * never the value or its length.
 */
export const warnIfCredentialHashingOff = (log: {
  warn: (message: string) => void;
}): void => {
  if (canHashCredentials()) return;
  log.warn(
    "CREDENTIAL_PEPPER_SECRET is not set, or is shorter than 32 characters: person keys and `onecli login` will not work until it is set. Generate one with: head -c 32 /dev/urandom | base64",
  );
};

/**
 * A hash no token has. A lookup that found no row compares against it, so
 * a guess at an id costs the same as a guess at a secret.
 */
export const NO_ROW_HASH = "0".repeat(64);

/** Constant-time compare of two hex hashes. */
export const hashesEqual = (a: string, b: string): boolean => {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ab.length === bb.length && timingSafeEqual(ab, bb);
};

/**
 * Which pepper `token` hashes to `storedHash` under: `"current"`, `"old"`,
 * or `null` for none. Every candidate is compared, in constant time each, so
 * the answer's timing does not depend on which one matched.
 */
export const matchCredential = (
  token: string,
  storedHash: string,
): "current" | "old" | null => {
  let match: "current" | "old" | null = null;
  const keys = pepperCandidates();
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!key) continue;
    const equal = hashesEqual(hashWithPepper(token, key), storedHash);
    if (equal && match === null) match = i === 0 ? "current" : "old";
  }
  return match;
};

const randomId = (): string => {
  const bytes = randomBytes(CREDENTIAL_ID_LENGTH);
  let out = "";
  // 256 is a multiple of 32, so `% 32` has no bias.
  for (const b of bytes) out += ID_ALPHABET[b % 32];
  return out;
};

/** 32 bytes as base62, left-padded to 43 characters. */
export const encodeSecret = (bytes: Buffer): string => {
  let n = BigInt(`0x${bytes.toString("hex") || "0"}`);
  let out = "";
  while (n > 0n) {
    out = SECRET_ALPHABET[Number(n % 62n)] + out;
    n /= 62n;
  }
  return out.padStart(CREDENTIAL_SECRET_LENGTH, SECRET_ALPHABET[0]);
};

export interface NewCredential {
  kind: CredentialKind;
  /** The 12-character id. Stored in plain. */
  tokenId: string;
  /** The whole token. Shown once, never stored or logged. */
  token: string;
  /** What to store. */
  secretHash: string;
}

/** Makes a new credential of one kind. */
export const makeCredential = (kind: CredentialKind): NewCredential => {
  const tokenId = randomId();
  const token = `${CREDENTIAL_PREFIXES[kind]}${tokenId}_${encodeSecret(randomBytes(32))}`;
  return { kind, tokenId, token, secretHash: hashCredential(token) };
};

export type ParsedCredential =
  | { kind: CredentialKind; tokenId: string }
  | { kind: "legacy"; scope: "workspace" | "organization" };

const ID_PART = `[${ID_ALPHABET}]{${CREDENTIAL_ID_LENGTH}}`;
const SECRET_PART = `[0-9A-Za-z]{${CREDENTIAL_SECRET_LENGTH}}`;
// Both are built from the one list of prefixes, so a new kind is one line
// there. No prefix holds a character a pattern reads as more than itself.
const NEW_SHAPE = new RegExp(
  `^(${Object.values(CREDENTIAL_PREFIXES).join("|")})(${ID_PART})_${SECRET_PART}$`,
);
const LEGACY_ORG = /^oc_org_[0-9a-f]{64}$/;
const LEGACY_WORKSPACE = /^oc_[0-9a-f]{64}$/;

const KIND_FOR_PREFIX: ReadonlyMap<string, CredentialKind> = new Map(
  Object.keys(CREDENTIAL_PREFIXES)
    .filter(isCredentialKind)
    .map((kind) => [CREDENTIAL_PREFIXES[kind], kind]),
);

/**
 * What a token is, from its shape alone, before any lookup. `null` for
 * anything that is not exactly one of the known shapes.
 */
export const parseCredential = (token: string): ParsedCredential | null => {
  const m = NEW_SHAPE.exec(token);
  if (m) {
    const kind = KIND_FOR_PREFIX.get(m[1] ?? "");
    const tokenId = m[2];
    if (kind && tokenId) return { kind, tokenId };
    return null;
  }
  if (LEGACY_ORG.test(token)) return { kind: "legacy", scope: "organization" };
  if (LEGACY_WORKSPACE.test(token)) {
    return { kind: "legacy", scope: "workspace" };
  }
  return null;
};
