/**
 * When a vault can use a service that was shared with it: the service is
 * turned on, not deleted, and, for an app, connected.
 *
 * One rule, said twice: as the filter a query uses (the fence of what an
 * agent session may be given) and as the answer for one row (the `usable`
 * flag of a vault's shared services list). They live side by side here so a
 * list never offers a service that a session start then refuses.
 */

/** The filter for a shared key. */
export const USABLE_SHARED_SECRET = { enabled: true, deletedAt: null } as const;

/** The filter for a shared app. */
export const USABLE_SHARED_CONNECTION = {
  ...USABLE_SHARED_SECRET,
  status: "connected",
} as const;

/** The same rule for one row. A key has no `status`. */
export const sharedServiceUsable = (row: {
  enabled: boolean;
  deletedAt: Date | null;
  status?: string;
}): boolean =>
  row.enabled === USABLE_SHARED_SECRET.enabled &&
  row.deletedAt === USABLE_SHARED_SECRET.deletedAt &&
  (row.status === undefined || row.status === USABLE_SHARED_CONNECTION.status);
