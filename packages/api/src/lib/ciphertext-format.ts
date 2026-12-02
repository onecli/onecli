import { isVersioned, parseV2 } from "./ciphertext-v2";

/**
 * Which format a stored value is in, told from its text alone. Nothing is
 * opened and no key is needed, so a count per format can run anywhere.
 *
 * - `v2`: `v2.<key id>.<body>`, with the id of its key.
 * - `v1-local`: the 3-part format from before v2 (`iv:tag:ciphertext`).
 * - `v1-envelope`: the 4-part format from before v2
 *   (`data key:iv:tag:ciphertext`).
 * - `unknown`: anything else, a later version included. Never rewritten.
 *
 * The answer never holds any part of the value but a v2 key id, which is a
 * label and not a secret.
 */
export type StoredFormat =
  | { readonly format: "v2"; readonly keyId: string }
  | { readonly format: "v1-local" }
  | { readonly format: "v1-envelope" }
  | { readonly format: "unknown" };

const BASE64_PART = /^[A-Za-z0-9+/]+={0,2}$/;

export const storedFormat = (stored: string): StoredFormat => {
  if (isVersioned(stored)) {
    try {
      return { format: "v2", keyId: parseV2(stored).keyId };
    } catch {
      return { format: "unknown" };
    }
  }
  const parts = stored.split(":");
  if (!parts.every((part) => BASE64_PART.test(part))) {
    return { format: "unknown" };
  }
  if (parts.length === 3) return { format: "v1-local" };
  if (parts.length === 4) return { format: "v1-envelope" };
  return { format: "unknown" };
};
