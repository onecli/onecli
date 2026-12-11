import { createHash, randomBytes } from "node:crypto";

import { encodeSecret } from "@onecli/api/lib/credentials";

/**
 * Per-test identifiers, all derived from one nonce.
 *
 * These ids are not cosmetic — they are the suite's Redis isolation mechanism.
 * Per-test databases isolate rows, but Redis is a single shared instance that is
 * never flushed between tests, and the gateway keys its state by these ids:
 * the connect cache as `connect:v11:{org}:{vault}:{session}:{host}` with a
 * 60-second TTL, and rate-limit counters as
 * `rate:{org}:{vault}:{rule}:{window}`. Keys hold ids only, never
 * the session's token.
 *
 * Two tests reusing an org/vault id therefore read each other's cached
 * resolution and share a rate-limit counter, and the resulting failure looks
 * like flake rather than like the collision it is. A fresh nonce per run also
 * means a re-run never inherits its own still-live cache entries.
 *
 * This is why the fixture builder exposes no parameter for any of these — a test
 * cannot pin one even by accident.
 */
export interface TestIds {
  readonly nonce: string;
  readonly org: string;
  readonly vault: string;
  /** The agent session every scenario starts with, on `vault`. */
  readonly session: string;
  /** The person who started `session` (and `otherSession`): an owner of the
   * organization. Apart from `user`, which the keys and the rules that name
   * a person own. */
  readonly starter: string;
  /** The vault's access profile: a rule for the vault's sessions names it. */
  readonly profile: string;
  /** The plaintext value sent as `Proxy-Authorization: Basic base64("x:<token>")`:
   * the session's `oc_agent_` token, stored hashed by `seedWorld`. */
  readonly sessionToken: string;
  /** The 12-character id inside `sessionToken`. */
  readonly sessionTokenId: string;
  /** A group of people, given the vault when a rule binds it. */
  readonly group: string;
  /** A second session, on a vault of its own, so a rule can bind a profile
   * that is NOT the caller's. */
  readonly otherSession: string;
  /** The second session's `oc_agent_` token. */
  readonly otherSessionToken: string;
  /** The second session's vault and its profile. */
  readonly otherVault: string;
  readonly otherProfile: string;
  readonly user: string;
  /** An `oc_` API key for the control-plane routes, in the exact old shape
   * (`oc_` and 64 hex): the gateway looks up no other shape. */
  readonly apiKey: string;
  /** An `oc_org_` key: the released-SDK org-approvals watcher's credential.
   * The exact old shape too (`oc_org_` and 64 hex). */
  readonly orgApiKey: string;
  /** Postgres identifier: starts with a letter, lowercase, no quoting needed. */
  readonly database: string;
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

/** An `oc_agent_` token, one per nonce, exactly the API's shape. */
const sessionTokenOf = (
  nonce: string,
  label = "session-token",
): { token: string; tokenId: string } => {
  const digest = createHash("sha256").update(`${nonce}:${label}`).digest();
  const tokenId = [...digest.subarray(0, 12)]
    .map((b) => ID_ALPHABET[b % 32])
    .join("");
  const secret = encodeSecret(digest);
  return { token: `oc_agent_${tokenId}_${secret}`, tokenId };
};

/** 64 lowercase hex characters, one value per nonce and label. */
const keyBody = (nonce: string, label: string): string =>
  createHash("sha256").update(`${nonce}:${label}`).digest("hex");

export const newTestIds = (): TestIds => {
  const nonce = randomBytes(9).toString("hex");
  const session = sessionTokenOf(nonce);
  return {
    nonce,
    org: `e2e-${nonce}-org`,
    vault: `e2e-${nonce}-ws`,
    session: `e2e-${nonce}-session`,
    starter: `e2e-${nonce}-starter`,
    profile: `e2e-${nonce}-ws-profile`,
    sessionToken: session.token,
    sessionTokenId: session.tokenId,
    group: `e2e-${nonce}-group`,
    otherSession: `e2e-${nonce}-session2`,
    otherSessionToken: sessionTokenOf(nonce, "other-session-token").token,
    otherVault: `e2e-${nonce}-ws2`,
    otherProfile: `e2e-${nonce}-ws2-profile`,
    user: `e2e-${nonce}-user`,
    apiKey: `oc_${keyBody(nonce, "api-key")}`,
    orgApiKey: `oc_org_${keyBody(nonce, "org-api-key")}`,
    database: `e2e_${nonce}`,
  };
};
