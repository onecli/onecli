/**
 * How far back an organization's audit log reads. A build may answer per
 * organization. Without an answer every organization keeps one day, the
 * same the dashboard showed a build without its own answer.
 *
 * A plain holder rather than an edition slot: every edition reads the same
 * default when the build passes nothing.
 */
export interface AuditRetentionHooks {
  /** Whole days of rows the organization may read. At least 1. */
  auditLogDays(organizationId: string): Promise<number>;
}

export const DEFAULT_AUDIT_LOG_DAYS = 1;

const defaultAuditRetention: AuditRetentionHooks = {
  auditLogDays: async () => DEFAULT_AUDIT_LOG_DAYS,
};

let current: AuditRetentionHooks = defaultAuditRetention;

/** Installed by `ensureEditionDefaults`, and by tests. `null` resets. */
export const initAuditRetentionHooks = (
  hooks: AuditRetentionHooks | null,
): void => {
  current = hooks ?? defaultAuditRetention;
};

export const getAuditRetentionHooks = (): AuditRetentionHooks => current;

/**
 * The oldest moment a row may have to be read. A build answer that is not
 * a positive whole number reads as the default, never as more.
 */
export const auditCutoff = async (
  organizationId: string,
  now: Date = new Date(),
): Promise<Date> => {
  const days = await current.auditLogDays(organizationId);
  const safe =
    Number.isFinite(days) && days >= 1
      ? Math.floor(days)
      : DEFAULT_AUDIT_LOG_DAYS;
  return new Date(now.getTime() - safe * 24 * 60 * 60 * 1000);
};
