import type { Vault } from "@/lib/api/v2-vaults";

/**
 * A vault as the API answers it, for tests: one the person manages, with
 * nothing in it and nobody else on it. A test names only what it is about.
 */
export const aVault = (over: Partial<Vault> = {}): Vault => ({
  id: "v1",
  name: "Engineering",
  slug: "engineering",
  logoUrl: null,
  color: "navy",
  sessionCount: 0,
  serviceCount: 0,
  needsAttention: false,
  needsAttentionSince: null,
  lastUsedAt: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  members: [],
  memberCount: 0,
  canManage: true,
  createdByYou: true,
  mcpUrl: "https://mcp.example.test/mcp/v1",
  ...over,
});
