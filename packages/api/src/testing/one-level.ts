import type {
  PermissionLevel,
  ServicePermissions,
} from "../services/permission-service";

/**
 * What a service with one level and no tools reads as (a key, an app with
 * no catalog): other reads and other writes are that level too, and cannot
 * be set apart. For a test's expected answer.
 */
export const oneLevel = (
  service: PermissionLevel | null,
): ServicePermissions => ({
  service,
  otherReads: service,
  otherWrites: service,
  otherSplit: false,
  tools: [],
});
