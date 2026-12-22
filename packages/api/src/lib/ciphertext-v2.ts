import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "crypto";

/**
 * Ciphertext format v2: `v2.<key id>.<base64url body>`.
 *
 * - The key id names the key that sealed the value: `l` and 8 hex chars of
 *   SHA-256 of a local key's bytes, or `k` and a short id from a key map.
 * - Local body: `iv (12) || ciphertext || tag (16)`.
 * - Envelope body: `len (2, big endian) || encrypted data key || iv (12) ||
 *   ciphertext || tag (16)`.
 * - AES-256-GCM, with additional data that binds the value to the id of its
 *   key and to its owner:
 *   `onecli:v2|key=<key id>|org=<org id>|table=<table>|row=<row id>|col=<column>`.
 *   The key id there is the label in the value's prefix, exactly as
 *   written, so a label cannot be changed without the open failing.
 *   `ownerAad` is the one place that builds the string.
 *
 * Old values never start with `v<digit>.` (base64 has no dot), so the
 * prefix alone tells the formats apart. New values are written in v2 unless
 * the write format setting says otherwise (`ciphertext-write-format.ts`).
 * The Rust twin is `apps/gateway/crates/crypto`, and
 * `ciphertext-v2.fixture.json` pins both.
 */

/** Who a ciphertext belongs to. Table and column are constants in code. */
export interface CiphertextOwner {
  readonly orgId: string;
  readonly table: string;
  readonly rowId: string;
  readonly column: string;
}

export const V2_PREFIX = "v2.";

const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;
const ALGORITHM = "aes-256-gcm";

const KEY_ID_PATTERN = /^[lk][0-9a-z]{1,16}$/;
const BODY_PATTERN = /^[A-Za-z0-9_-]+$/;
const VERSION_PATTERN = /^(v\d{1,4})\./;

/**
 * Refuse a malformed owner: each field must be non-empty and free of the
 * `|` separator.
 */
export const checkOwner = (owner: CiphertextOwner): void => {
  const fields = [owner.orgId, owner.table, owner.rowId, owner.column];
  if (fields.some((f) => f === "" || f.includes("|"))) {
    throw new Error("invalid ciphertext owner");
  }
};

/**
 * The additional data a v2 value is sealed with: the id of its key (the
 * label in the value's prefix, as written) and its owner. The one place
 * that builds the string.
 *
 * Two different inputs never give the same string. No field holds `|` (a
 * key id is `l` or `k` and lowercase letters or digits, and `checkOwner`
 * refuses it in the rest), so the string always splits on `|` into the same
 * six parts: the format name, then five fields, each a fixed name and its
 * value. A `=` inside a value changes nothing: the name ends at the first
 * `=` of its part.
 */
export const ownerAad = (keyId: string, owner: CiphertextOwner): string => {
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new Error("invalid v2 ciphertext: bad key id");
  }
  checkOwner(owner);
  return `onecli:v2|key=${keyId}|org=${owner.orgId}|table=${owner.table}|row=${owner.rowId}|col=${owner.column}`;
};

/** The id of a local key: `l` and the first 8 hex chars of SHA-256 of it. */
export const localKeyId = (key: Buffer): string =>
  `l${createHash("sha256").update(key).digest("hex").slice(0, 8)}`;

/** A parsed v2 value: its key id and its raw body. */
export interface V2Value {
  readonly keyId: string;
  readonly body: Buffer;
}

/** Whether a stored value carries a version prefix (`v<digits>.`). */
export const isVersioned = (stored: string): boolean =>
  VERSION_PATTERN.test(stored);

/**
 * Parse a stored v2 value. Throws for another version or a malformed value.
 * Errors name the version or key id, never the value.
 */
export const parseV2 = (stored: string): V2Value => {
  const version = VERSION_PATTERN.exec(stored)?.[1];
  if (version !== "v2") {
    throw new Error(
      version
        ? `unsupported ciphertext version ${version}`
        : "not a versioned ciphertext",
    );
  }
  const parts = stored.split(".");
  const keyId = parts[1];
  const body = parts[2];
  if (parts.length !== 3 || !keyId || !body) {
    throw new Error("invalid v2 ciphertext: expected v2.<key id>.<body>");
  }
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new Error("invalid v2 ciphertext: bad key id");
  }
  const decoded = Buffer.from(body, "base64url");
  // Only the canonical encoding, as the Rust reader: no stray trailing bits.
  if (!BODY_PATTERN.test(body) || decoded.toString("base64url") !== body) {
    throw new Error(`invalid v2 ciphertext body (key id ${keyId})`);
  }
  return { keyId, body: decoded };
};

/**
 * Open `iv || ciphertext || tag` with a 32-byte key and the additional data
 * of the value's key id and owner. `keyId` is the label from the value's
 * prefix. Any other owner, or any other label, fails with the GCM error.
 */
export const openSealed = (
  key: Buffer,
  keyId: string,
  sealed: Buffer,
  owner: CiphertextOwner,
): string => {
  if (sealed.length < IV_LENGTH + AUTH_TAG_LENGTH) {
    throw new Error("invalid v2 ciphertext: body too short");
  }
  const iv = sealed.subarray(0, IV_LENGTH);
  const tag = sealed.subarray(sealed.length - AUTH_TAG_LENGTH);
  const ciphertext = sealed.subarray(
    IV_LENGTH,
    sealed.length - AUTH_TAG_LENGTH,
  );
  const decipher = createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAAD(Buffer.from(ownerAad(keyId, owner), "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString("utf8");
};

/**
 * `iv || ciphertext || tag` under a key, its id and an owner, with a fresh
 * random IV.
 */
const sealFresh = (
  key: Buffer,
  keyId: string,
  plaintext: string,
  owner: CiphertextOwner,
): Buffer => {
  const aad = Buffer.from(ownerAad(keyId, owner), "utf8");
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]);
};

/** A whole v2 value from its key id and body. */
const formatV2 = (keyId: string, body: Buffer): string => {
  if (!KEY_ID_PATTERN.test(keyId)) {
    throw new Error("invalid v2 ciphertext: bad key id");
  }
  return `${V2_PREFIX}${keyId}.${body.toString("base64url")}`;
};

/** An envelope body: `len (2) || encrypted data key || sealed`. */
const joinEnvelopeBody = (encryptedDataKey: Buffer, sealed: Buffer): Buffer => {
  if (encryptedDataKey.length === 0 || encryptedDataKey.length > 0xffff) {
    throw new Error("invalid v2 envelope body: bad data key length");
  }
  const length = Buffer.alloc(2);
  length.writeUInt16BE(encryptedDataKey.length, 0);
  return Buffer.concat([length, encryptedDataKey, sealed]);
};

/**
 * Seal a whole local v2 value, `v2.<key id>.<iv || ciphertext || tag>`,
 * with a fresh random IV.
 *
 * One `keyId` goes both under the seal and into the label, so the two can
 * never differ: a writer cannot seal under one id and name another.
 * `keyId` must be the id of `key` (`localKeyId`).
 */
export const sealLocal = (
  key: Buffer,
  keyId: string,
  plaintext: string,
  owner: CiphertextOwner,
): string => formatV2(keyId, sealFresh(key, keyId, plaintext, owner));

/**
 * Seal a whole envelope v2 value,
 * `v2.<key id>.<len || encrypted data key || iv || ciphertext || tag>`, with
 * a fresh random IV, under an envelope's data key.
 *
 * One `keyId` goes both under the seal and into the label, as in
 * `sealLocal`. `keyId` names the key that wrapped the data key.
 */
export const sealEnvelope = (
  dataKey: Buffer,
  keyId: string,
  encryptedDataKey: Buffer,
  plaintext: string,
  owner: CiphertextOwner,
): string =>
  formatV2(
    keyId,
    joinEnvelopeBody(
      encryptedDataKey,
      sealFresh(dataKey, keyId, plaintext, owner),
    ),
  );

/** An envelope body split into its encrypted data key and sealed part. */
export interface EnvelopeBody {
  readonly encryptedDataKey: Buffer;
  readonly sealed: Buffer;
}

/** Split an envelope body: `len (2) || encrypted data key || sealed`. */
export const splitEnvelopeBody = (body: Buffer): EnvelopeBody => {
  if (body.length < 2) {
    throw new Error("invalid v2 envelope body: too short");
  }
  const keyLength = body.readUInt16BE(0);
  if (
    keyLength === 0 ||
    body.length < 2 + keyLength + IV_LENGTH + AUTH_TAG_LENGTH
  ) {
    throw new Error("invalid v2 envelope body: bad data key length");
  }
  return {
    encryptedDataKey: body.subarray(2, 2 + keyLength),
    sealed: body.subarray(2 + keyLength),
  };
};
