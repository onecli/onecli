import { hkdfSync } from "node:crypto";
import { OAUTH_STATE_SECRET, SECRET_ENCRYPTION_KEY } from "../env";

const cached = new Map<string, Buffer>();

/**
 * A 32 byte key for one use, derived with HKDF-SHA256 from the server
 * secret the API already holds for signing (the OAuth state secret, else
 * the secret encryption key, the same order the OAuth state signer reads
 * them in). The label names the use, so two uses never share a key, and
 * the database holds none of them. No new setting. Fails closed when
 * neither secret is set: `use` says what could not be done.
 */
export const derivedKey = (label: string, use: string): Buffer => {
  const known = cached.get(label);
  if (known) return known;
  const secret = OAUTH_STATE_SECRET || SECRET_ENCRYPTION_KEY;
  if (!secret) {
    throw new Error(
      `${use} needs OAUTH_STATE_SECRET or SECRET_ENCRYPTION_KEY.`,
    );
  }
  const key = Buffer.from(
    hkdfSync("sha256", secret, Buffer.alloc(0), label, 32),
  );
  cached.set(label, key);
  return key;
};
