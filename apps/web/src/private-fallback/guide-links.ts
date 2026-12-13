// `@private/guide-links` resolves here when this build has no `src/private`
// folder (tsconfig `paths`): today's self-host behaviour, exactly.

/** Setup guides open at their self-hosted section. */
export const selfHostedGuides = (): boolean => true;

/** The connect screen offers the managed service as a shortcut. */
export const managedShortcut = (): boolean => true;
