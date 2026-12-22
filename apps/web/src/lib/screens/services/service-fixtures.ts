import type { Service } from "@/lib/api/v2-services";

/**
 * Test data only: one ready API key in vault `v1`, as the API answers it.
 * A test names only what it is about.
 */
export const aService = (over: Partial<Service> = {}): Service => ({
  id: "svc1",
  vaultId: "v1",
  kind: "api_key",
  name: "Service 1",
  app: null,
  hosts: ["api.stripe.com"],
  state: "ready",
  permissionSummary: { service: "allow", allow: 0, ask: 0, never: 0 },
  allowPlainHttp: false,
  createdAt: "2026-11-02T10:00:00.000Z",
  rotatedAt: "2026-11-02T10:00:00.000Z",
  lastUsedAt: null,
  enabled: true,
  version: 0,
  deletedAt: null,
  purgeAt: null,
  source: null,
  ...over,
});
