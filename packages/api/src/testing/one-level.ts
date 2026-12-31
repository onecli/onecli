import type {
  PermissionLevel,
  ServicePermissions,
} from "../services/permission-service";

/**
 * What a service with one level and no tools reads as (a key, an app with
 * no catalog): other reads and other writes are that level too, and cannot
 * be set apart. For a test's expected answer, so without `ungranted`, which
 * the API gives on the service's summary only.
 */
export const oneLevel = (
  service: PermissionLevel | null,
): Omit<ServicePermissions, "ungranted"> => ({
  service,
  otherReads: service,
  otherWrites: service,
  otherSplit: false,
  tools: [],
  notGranted: [],
  grantSetAtApp: false,
});
