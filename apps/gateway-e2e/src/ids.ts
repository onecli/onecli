import { createHash, randomBytes } from "node:crypto";

import { encodeSecret } from "@onecli/api/lib/credentials";

/**
 * Per-test identifiers, all derived from one nonce.
 *
 * These ids are not cosmetic — they are the suite's Redis isolation mechanism.
 * Per-test databases isolate rows, but Redis is a single shared instance that is
 * never flushed between tests, and the gateway keys its state by these ids:
 * the connect cache as `connect:v10:{org}:{workspace}:{agent}:{host}` with a
 * 60-second TTL, and rate-limit counters as
 * `rate:{org}:{workspace}:{rule}:{agent}:{window}`. Keys hold ids only, never
 * the agent's token.
 *
 * Two tests reusing an org/workspace id therefore read each other's cached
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
  readonly workspace: string;
  readonly agent: string;
  /** The workspace's vault profile: the agent is on it, and a rule naming
   * the agent's access names it. */
  readonly profile: string;
  /** The plaintext value sent as `Proxy-Authorization: Basic base64("x:<token>")`:
   * the agent's `oc_agent_` credential, stored hashed by `seedWorld`. */
  readonly agentToken: string;
  /** The 12-character id inside `agentToken`. */
  readonly agentTokenId: string;
  /** A group of people, granted to the workspace when a rule binds it. */
  readonly group: string;
  /** A second agent, on a vault of its own, so a rule can bind a principal
   * that is NOT the caller. */
  readonly otherAgent: string;
  /** The second agent's vault and its profile. */
  readonly otherWorkspace: string;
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
const agentCredential = (nonce: string): { token: string; tokenId: string } => {
  const digest = createHash("sha256").update(`${nonce}:agent-token`).digest();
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
  const credential = agentCredential(nonce);
  return {
    nonce,
    org: `e2e-${nonce}-org`,
    workspace: `e2e-${nonce}-ws`,
    agent: `e2e-${nonce}-agent`,
    profile: `e2e-${nonce}-ws-profile`,
    agentToken: credential.token,
    agentTokenId: credential.tokenId,
    group: `e2e-${nonce}-group`,
    otherAgent: `e2e-${nonce}-agent2`,
    otherWorkspace: `e2e-${nonce}-ws2`,
    otherProfile: `e2e-${nonce}-ws2-profile`,
    user: `e2e-${nonce}-user`,
    apiKey: `oc_${keyBody(nonce, "api-key")}`,
    orgApiKey: `oc_org_${keyBody(nonce, "org-api-key")}`,
    database: `e2e_${nonce}`,
  };
};
