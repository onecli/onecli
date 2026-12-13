import { randomBytes } from "node:crypto";

import {
  derivePepper,
  encodeSecret,
  hashWithPepper,
} from "@onecli/api/lib/credentials";

/**
 * Tokens and keys made the way the API makes them, for the gateway to check.
 *
 * The hash is computed by the API's own code (`@onecli/api/lib/credentials`)
 * and checked by the gateway binary, so every scenario that uses one is a
 * cross-language assertion: the two sides must derive the same pepper and
 * the same HMAC, or the gateway refuses.
 */

export { E2E_PEPPER, E2E_PEPPER_EARLIER } from "./pepper.js";

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

const randomId = (): string =>
  [...randomBytes(12)].map((b) => ID_ALPHABET[b % 32]).join("");

export interface MadeToken {
  /** The whole token. */
  readonly token: string;
  /** The 12-character id inside it. */
  readonly tokenId: string;
  /** The 43-character secret part. */
  readonly secret: string;
}

/** A token of one of the two new families, exactly the API's shape. */
export const newToken = (prefix: "oc_agent_" | "oc_key_"): MadeToken => {
  const tokenId = randomId();
  const secret = encodeSecret(randomBytes(32));
  return { token: `${prefix}${tokenId}_${secret}`, tokenId, secret };
};

/** An old key, exactly its shape: the prefix and 64 hex characters. */
export const oldKey = (prefix: "oc_" | "oc_org_"): string =>
  `${prefix}${randomBytes(32).toString("hex")}`;

/** What the API stores for `token` under `pepperSecret`. */
export const storedHash = (token: string, pepperSecret: string): string =>
  hashWithPepper(token, derivePepper(pepperSecret));

/** The derived pepper bytes, in hex: must never appear in any output. */
export const pepperHex = (pepperSecret: string): string =>
  derivePepper(pepperSecret).toString("hex");
