import type {
  PermissionLevel,
  Service,
  ServicePermissions,
} from "@/lib/api/v2-services";

const noTools = { allow: 0, ask: 0, never: 0 };

/**
 * Test data only: the permission summary of a key at Always allow. Both
 * levels for other requests are the service's own, unless `over` sets one.
 */
export const aSummary = (
  over: Partial<Service["permissionSummary"]> = {},
): Service["permissionSummary"] => {
  const { service = "allow" } = over;
  return {
    service,
    otherReads: service,
    otherWrites: service,
    exhaustive: false,
    ...noTools,
    read: noTools,
    write: noTools,
    ungranted: [],
    missingPermissions: false,
    ...over,
  };
};

/**
 * Test data only: what agents may do with a service that takes one level
 * for every other request. `over` is its tools, or two levels.
 */
export const permissionsAt = (
  service: PermissionLevel | null,
  over: Partial<ServicePermissions> = {},
): ServicePermissions => ({
  service,
  otherReads: service,
  otherWrites: service,
  otherSplit: false,
  tools: [],
  ...over,
});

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
  permissionSummary: aSummary(),
  allowPlainHttp: false,
  createdAt: "2026-11-02T10:00:00.000Z",
  rotatedAt: "2026-11-02T10:00:00.000Z",
  lastUsedAt: null,
  enabled: true,
  version: 0,
  deletedAt: null,
  purgeAt: null,
  source: null,
  keyPermissions: null,
  ...over,
});
