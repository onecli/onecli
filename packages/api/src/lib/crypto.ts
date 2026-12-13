import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import type { CryptoService } from "./crypto-types";
import { SECRET_ENCRYPTION_KEY, SECRET_ENCRYPTION_KEYS_OLD } from "./env";
import { parseOldKeys, type OldKey } from "./crypto-old-keys";
import {
  checkOwner,
  isVersioned,
  localKeyId,
  openSealed,
  parseV2,
  sealLocal,
  type CiphertextOwner,
} from "./ciphertext-v2";
import { writeFormat } from "./ciphertext-write-format";

export type { CryptoService };

const ALGORITHM = "aes-256-gcm";
const IV_LENGTH = 12;
const AUTH_TAG_LENGTH = 16;

const loadKey = (): Buffer | null => {
  const keyBase64 = SECRET_ENCRYPTION_KEY;
  if (!keyBase64) return null;

  const key = Buffer.from(keyBase64, "base64");
  if (key.length !== 32) {
    throw new Error(
      `SECRET_ENCRYPTION_KEY must be exactly 32 bytes (got ${key.length}). ` +
        `Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`,
    );
  }

  return key;
};

let cachedKey: Buffer | null | undefined;

const getKey = (): Buffer => {
  if (cachedKey === undefined) {
    cachedKey = loadKey();
  }
  if (!cachedKey) {
    throw new Error(
      "SECRET_ENCRYPTION_KEY is not set. " +
        "Secret encryption requires this env var. " +
        `Generate one with: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`,
    );
  }
  return cachedKey;
};

/**
 * Seal for an owner, in the format the write format setting names. v2 (the
 * default) binds the value to the id of its key and to its owner. `v1` is
 * the 3-part format from before v2, which opens for any owner. A malformed
 * owner or a bad setting is refused either way.
 */
const encrypt = async (
  plaintext: string,
  owner: CiphertextOwner,
): Promise<string> => {
  checkOwner(owner);
  const format = writeFormat();
  const key = getKey();
  if (format === "v2") {
    return sealLocal(key, localKeyId(key), plaintext, owner);
  }
  const iv = randomBytes(IV_LENGTH);

  const cipher = createCipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });

  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);

  const authTag = cipher.getAuthTag();

  return [
    iv.toString("base64"),
    authTag.toString("base64"),
    encrypted.toString("base64"),
  ].join(":");
};

let cachedOldKeys: readonly OldKey[] | undefined;

/**
 * The old keys (`SECRET_ENCRYPTION_KEYS_OLD`), parsed once. A bad setting
 * throws by place, never by value. Read only to open a v2 value that names
 * an id other than the current key's.
 */
const getOldKeys = (): readonly OldKey[] => {
  if (cachedOldKeys === undefined) {
    if (cachedKey === undefined) cachedKey = loadKey();
    cachedOldKeys = parseOldKeys(SECRET_ENCRYPTION_KEYS_OLD, cachedKey);
  }
  return cachedOldKeys;
};

const openLegacy = async (encrypted: string): Promise<string> => {
  if (isVersioned(encrypted)) {
    throw new Error("a versioned ciphertext needs its owner to open");
  }
  const key = getKey();
  const [ivB64, authTagB64, ciphertextB64] = encrypted.split(":");

  if (!ivB64 || !authTagB64 || !ciphertextB64) {
    throw new Error("invalid encrypted format: expected iv:authTag:ciphertext");
  }

  const iv = Buffer.from(ivB64, "base64");
  const authTag = Buffer.from(authTagB64, "base64");
  const ciphertext = Buffer.from(ciphertextB64, "base64");

  if (iv.length !== IV_LENGTH) {
    throw new Error(
      `invalid IV length: expected ${IV_LENGTH}, got ${iv.length}`,
    );
  }

  if (authTag.length !== AUTH_TAG_LENGTH) {
    throw new Error(
      `invalid auth tag length: expected ${AUTH_TAG_LENGTH}, got ${authTag.length}`,
    );
  }

  const decipher = createDecipheriv(ALGORITHM, key, iv, {
    authTagLength: AUTH_TAG_LENGTH,
  });
  decipher.setAuthTag(authTag);

  const decrypted = Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]);

  return decrypted.toString("utf8");
};

/**
 * Open a stored value for its owner. A v2 value must name this server's
 * local key and match the owner. An old 3-part value opens as it always
 * has, with no owner check (it was sealed with none). Both formats open
 * whatever the write format setting says.
 */
export const openStored = async (
  stored: string,
  owner: CiphertextOwner,
): Promise<string> => {
  if (!isVersioned(stored)) {
    checkOwner(owner);
    return openLegacy(stored);
  }
  const { keyId, body } = parseV2(stored);
  const key = getKey();
  // Two checks: the label must be this key's id, and the seal covers the
  // label, so a changed one fails there too.
  if (keyId === localKeyId(key)) return openSealed(key, keyId, body, owner);
  // An old key opens only the value whose id names it: the lookup is by
  // id, never a try of each key.
  const old = getOldKeys().find((k) => k.id === keyId);
  if (!old) throw new Error(`unknown ciphertext key id ${keyId}`);
  return openSealed(old.key, keyId, body, owner);
};

export const cryptoService: CryptoService = {
  encrypt,
  decrypt: openStored,
  canSeal: () => {
    try {
      getKey();
      return true;
    } catch {
      // No key, or one of the wrong length: nothing can be sealed.
      return false;
    }
  },
  assertReady: () => {
    getOldKeys();
  },
  currentKeyId: () => {
    try {
      return localKeyId(getKey());
    } catch {
      // No key, or one of the wrong length: nothing is current.
      return null;
    }
  },
  opensKeyId: (keyId) => {
    try {
      return (
        keyId === localKeyId(getKey()) ||
        getOldKeys().some((k) => k.id === keyId)
      );
    } catch {
      // No key, or a bad setting: this server opens nothing.
      return false;
    }
  },
  keySetting: "SECRET_ENCRYPTION_KEY",
};
