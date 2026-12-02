/**
 * The dashboard URLs that are only redirects now: every old address of a
 * page that moved to a 3.0 screen. Their page renders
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
  // The account's audit log is gone: an old link opens the account.
  "/account/audit-logs",
] as const;

const SEGMENT = "[^/]+";

/**
 * Every old workspace address, at any depth. One page answers them all
 * (`w/[workspaceId]/[...rest]`): it draws only a skeleton while it asks
 * `/v2` where the vault lives, then sends the browser to the 3.0 screen.
 * A client page, so the route-tree check above cannot see it forward.
 */
const OLD_WORKSPACE = /^\/w\/[^/]+(?:\/.*)?$/;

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
  OLD_WORKSPACE.test(pathname) ||
  ORG_INDEX.test(pathname);

/**
 * The account's addresses (`lib/account/account-page`, every page under
 * `/account`): the person's profile, a page in the 3.0 shell.
 */
export const isAccountPath = (pathname: string): boolean =>
  /^\/account(?:\/|$)/.test(pathname);
