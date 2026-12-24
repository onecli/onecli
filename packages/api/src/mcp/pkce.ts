import { createHash } from "node:crypto";
import { hashesEqual } from "../lib/credentials";

/**
 * The proof an app sends with its sign-in (PKCE, RFC 7636, `S256` only).
 * The app keeps a secret, the verifier, and sends its SHA-256 with the
 * request, the challenge. It shows the verifier when it trades its code, so
 * a code alone, read off a return address, is worth nothing.
 */

/** A challenge: the 32 bytes of a SHA-256 as base64url, no padding. */
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;

/** A verifier: 43 to 128 unreserved characters (RFC 7636 §4.1). */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export const isCodeChallenge = (value: string): boolean =>
  CHALLENGE.test(value);

export const isCodeVerifier = (value: string): boolean => VERIFIER.test(value);

/** Whether `verifier` is the secret behind `challenge`. Constant time. */
export const provesChallenge = (verifier: string, challenge: string): boolean =>
  hashesEqual(
    createHash("sha256").update(verifier, "ascii").digest("base64url"),
    challenge,
  );
