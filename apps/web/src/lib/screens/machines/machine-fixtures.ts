import type { AuthKey, Machine } from "@/lib/api/v2-machines";

/**
 * Test data only: a vault's machine and an auth key, as the API answers
 * them. A test names only what it is about.
 */
export const aMachine = (over: Partial<Machine> = {}): Machine => ({
  id: "mch1",
  name: "ci-runner",
  description: "Runs the nightly build",
  vaultId: "v1",
  paused: false,
  createdAt: "2026-11-01T10:00:00.000Z",
  lastUsedAt: "2026-12-01T10:00:00.000Z",
  authKeyCount: 1,
  liveSessionCount: 2,
  createdBy: { person: "Dana Levi", keyName: null, left: false },
  canChange: true,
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
