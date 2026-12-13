import { createCipheriv } from "crypto";
import {
  localKeyId,
  ownerAad,
  type CiphertextOwner,
} from "../lib/ciphertext-v2";

/**
 * Test only: seal a v2 value with a fixed IV, so the fixture strings are
 * exact. Production code never imports this file
 * (`ciphertext-v2.test.ts` checks it): production seals with a fresh random
 * IV (`sealLocal` and `sealEnvelope` in `lib/ciphertext-v2.ts`).
 */

/** `iv || ciphertext || tag` under a key, its id, an IV and an owner. */
export const sealWithIv = (
  key: Buffer,
  keyId: string,
  iv: Buffer,
  plaintext: string,
  owner: CiphertextOwner,
): Buffer => {
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(ownerAad(keyId, owner), "utf8"));
  const ciphertext = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  return Buffer.concat([iv, ciphertext, cipher.getAuthTag()]);
};

/** A whole local v2 value. */
export const sealLocalWithIv = (
  key: Buffer,
  iv: Buffer,
  plaintext: string,
  owner: CiphertextOwner,
): string => {
  const keyId = localKeyId(key);
  return `v2.${keyId}.${sealWithIv(key, keyId, iv, plaintext, owner).toString("base64url")}`;
};

/** A whole envelope v2 value: `len || encrypted data key || sealed`. */
export const sealEnvelopeWithIv = (
  keyId: string,
  dataKey: Buffer,
  encryptedDataKey: Buffer,
  iv: Buffer,
  plaintext: string,
  owner: CiphertextOwner,
): string => {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(encryptedDataKey.length, 0);
  const body = Buffer.concat([
    length,
    encryptedDataKey,
    sealWithIv(dataKey, keyId, iv, plaintext, owner),
  ]);
  return `v2.${keyId}.${body.toString("base64url")}`;
};
