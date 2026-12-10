/**
 * What a build adds to the usage answer: more counts, by name, for the
 * same vaults and time the shared counts cover.
 *
 * It is handed the vault ids the caller was already fenced to, and nothing
 * wider, so what it counts cannot reach past them. A plain holder: every
 * edition reads the same default when the build passes nothing, which adds
 * no count.
 */
export interface UsageCountScope {
  organizationId: string;
  /** The vaults the caller can use, after `?vault=`. Never empty. */
  vaultIds: readonly string[];
  sessionId?: string;
  /** The start of the first day counted, UTC. */
  since: Date;
}

export type UsageExtraCounts = (
  scope: UsageCountScope,
) => Promise<Record<string, number>>;

const noExtraCounts: UsageExtraCounts = async () => ({});

let current: UsageExtraCounts = noExtraCounts;

/** Installed by `ensureEditionDefaults`, and by tests. `null` resets. */
export const initUsageExtraCounts = (hook: UsageExtraCounts | null): void => {
  current = hook ?? noExtraCounts;
};

export const getUsageExtraCounts = (): UsageExtraCounts => current;
