/**
 * The dashboard URLs that are only redirects now: every old address of a
 * page that moved. Their page renders
 * nothing; the server answers with the new address.
 *
 * Next streams that answer to the browser inside the page, so it is applied
 * only once the dashboard has mounted, which on cloud waits for sign-in to
 * resolve. Until it lands, the dashboard shows the landing skeleton for these
 * URLs instead of drawing the old page's scope around an empty panel
 * (`PendingDashboard`, and the dashboard layout).
 *
 * One pattern per page template, segments as the URL spells them (route
 * groups dropped, `*` for one dynamic segment). `redirect-only-routes.test.ts`
 * checks this list against the `page.tsx` files on disk, both ways: a page
 * that stops redirecting, or a new redirect page, fails it.
 */
export const REDIRECT_ONLY_ROUTES = [
  // Settings is its first tab, General.
  "/o/*/settings",
  // Activity is Usage's second tab: a vault's old Activity address opens
  // it, kept to that vault.
  "/o/*/v/*/activity",
  // A session opens in a panel over its vault's list: its old address
  // opens that, with the request a link named.
  "/o/*/v/*/sessions/*",
  // The account's audit log is gone: an old link opens the account.
  "/account/audit-logs",
] as const;

const SEGMENT = "[^/]+";

/**
 * The short link to a vault (`/v/<vaultId>`, with its query): the page
 * draws only a skeleton while it asks `/v2` which organization the vault
 * is in, then sends the browser into the vault. A client page, so the
 * route-tree check above cannot see it forward.
 */
const VAULT_LINK = /^\/v\/[^/]+\/?$/;

/**
 * The org index (`/org`): a client page too, drawing a spinner while it
 * asks `/v2/me` for the person's default org, then forwarding there.
 */
const ORG_INDEX = /^\/org\/?$/;

const ROUTE_SOURCES: string[] = REDIRECT_ONLY_ROUTES.map((route: string) =>
  route
    .split("/")
    .map((part) => (part === "*" ? SEGMENT : part))
    .join("/"),
);

/** Null with no route listed: an empty alternation would match "/". */
const PATTERN =
  ROUTE_SOURCES.length > 0
    ? new RegExp(`^(?:${ROUTE_SOURCES.join("|")})/?$`)
    : null;

/** Whether `pathname` is one of the dashboard's old addresses, a page that
 *  only forwards to its new one. */
export const isRedirectOnlyPath = (pathname: string): boolean =>
  (PATTERN?.test(pathname) ?? false) ||
  VAULT_LINK.test(pathname) ||
  ORG_INDEX.test(pathname);

/**
 * The account's addresses (`lib/account/account-page`, every page under
 * `/account`): the person's profile, a page in the shell.
 */
export const isAccountPath = (pathname: string): boolean =>
  /^\/account(?:\/|$)/.test(pathname);
