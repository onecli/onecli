// `@private/request-policy` resolves here when this build has no
// `src/private` folder (tsconfig `paths`): today's self-host behaviour,
// exactly. No nonce CSP (a self-host CSP is its own design, since its
// origins are set at runtime), and the local sign-in pages.

/** Each page load gets its own nonce Content-Security-Policy. */
export const perRequestCsp = (): boolean => false;

/** This dashboard runs the local sign-in: setup errors are reported and
 * form posts on its sign-in pages are forwarded to the api. */
export const localSignInPages = (): boolean => true;
