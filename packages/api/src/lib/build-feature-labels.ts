/**
 * The label table the dashboard's locks use: each key names a
 * feature a build may add, with the human label its dialog shows.
 * Pure and dependency-free, safe to import from any runtime.
 *
 * Deliberately not the same set as the plan features: deny-mode, manual
 * approvals and rate limits have no key here. The `groups` key is shared
 * with the plan features on purpose. A build adds keys for its own screens,
 * which the dashboard's lock merges in.
 */
export const BUILD_FEATURE_LABELS = {
  groups: "Directory groups",
  access_limits: "Resource-level access",
  workspace_sharing: "Workspace sharing",
  members_directory: "Members directory API",
  ha: "Multi-instance operation",
} as const;

export type BuildFeature = keyof typeof BUILD_FEATURE_LABELS;

/** Narrows an arbitrary string to a known key of the table. */
export const isBuildFeature = (value: string): value is BuildFeature =>
  Object.hasOwn(BUILD_FEATURE_LABELS, value);
