import type { AuthKey, Identity } from "@/lib/api/v2-identities";

/**
 * Test data only: a vault's identity, a person's computer and an auth key,
 * as the API answers them. A test names only what it is about.
 */
export const anIdentity = (over: Partial<Identity> = {}): Identity => ({
  id: "idn1",
  kind: "vault",
  name: "ci-runner",
  description: "Runs the nightly build",
  vaultId: "v1",
  owner: null,
  paused: false,
  createdAt: "2026-11-01T10:00:00.000Z",
  lastUsedAt: "2026-12-01T10:00:00.000Z",
  authKeyCount: 1,
  liveSessionCount: 2,
  createdBy: { person: "Dana Levi", keyName: null },
  canChange: true,
  ...over,
});

export const aComputer = (over: Partial<Identity> = {}): Identity =>
  anIdentity({
    id: "cmp1",
    kind: "computer",
    name: "dana-mbp",
    description: null,
    vaultId: null,
    owner: { id: "u1", name: "Dana Levi", email: "dana@example.com" },
    liveSessionCount: 0,
    ...over,
  });

export const anAuthKey = (over: Partial<AuthKey> = {}): AuthKey => ({
  id: "ak1",
  name: "First key",
  createdAt: "2026-11-01T10:00:00.000Z",
  expiresAt: "2099-01-01T00:00:00.000Z",
  lastUsedAt: null,
  ...over,
});
