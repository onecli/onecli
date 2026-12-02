// `@private/browser-auth` resolves here when this build has no `src/private`
// folder (tsconfig `paths`): today's self-host behaviour, exactly. The
// session cookie authenticates, and the page's runtime addresses win.

/** Calls carry the sign-in's bearer token instead of the session cookie. */
export const bearerAuth = false;

/** The api and gateway addresses are the baked ones, never a runtime
 * address the page injects. */
export const pinnedOrigins = false;
