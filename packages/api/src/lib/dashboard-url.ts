import { appOrigin } from "./public-origins";
import { configuredAppUrl } from "./app-origin";

/**
 * Absolute URL to a dashboard page.
 *
 * `fallbackOrigin` is used only when no `APP_URL` was explicitly configured —
 * pass the caller's request origin (`getRequestOrigin(...)`) when there is a
 * request in scope, so self-hosted deployments stop handing out
 * `http://localhost:10254` links they can't reach.
 *
 * Omit it when the link must reach the dashboard even though this process may
 * be answering on a different origin — a deployment that serves the API and the
 * dashboard on separate hosts configures `APP_URL`, so it wins and the link
 * stays on the dashboard. Third-party redirect URLs (payment checkout/return)
 * are that case.
 */
export const dashboardUrl = (path: string, fallbackOrigin?: string): string =>
  `${configuredAppUrl() ?? fallbackOrigin ?? appOrigin()}${path}`;

/**
 * A vault's short link, `/v/<vaultId>`: it names no organization, and the
 * dashboard forwards it into the vault. The one address of a vault that the
 * API, the gateway and the CLI print. `query` is a fixed string of our own,
 * its values already encoded.
 */
export const vaultShortUrl = (
  vaultId: string,
  query = "",
  fallbackOrigin?: string,
): string =>
  dashboardUrl(`/v/${encodeURIComponent(vaultId)}${query}`, fallbackOrigin);

/**
 * The link that opens a vault with its Add service dialog on one app:
 * `/v/<vaultId>?add=<app>`.
 */
export const addServiceUrl = (
  vaultId: string,
  app: string,
  fallbackOrigin?: string,
): string =>
  vaultShortUrl(vaultId, `?add=${encodeURIComponent(app)}`, fallbackOrigin);

/**
 * The link where a person adds one more account of an app the vault has:
 * `/v/<vaultId>?add=<app>&another=1&session=<id>`. The page it opens goes
 * to the app's own sign-in, and ends by offering to let that agent session
 * use the new account. The link by itself gives the session nothing.
 */
export const anotherAccountUrl = (
  vaultId: string,
  app: string,
  sessionId: string,
): string =>
  vaultShortUrl(
    vaultId,
    `?${new URLSearchParams({ add: app, another: "1", session: sessionId })}`,
  );

/**
 * The page where a person answers the calls the gateway holds for one
 * agent session: `/approve/<vaultId>/<sessionId>`. A page of its own, with
 * no dashboard around it: it shows the request that waits, what it would
 * do, and Deny and Approve. Both ids are in the path, which is what a
 * sign-in on the way keeps.
 *
 * Always on the dashboard's own address, never the caller's: a link a
 * person is asked to open takes nothing from a request's headers.
 */
export const approvePageUrl = (vaultId: string, sessionId: string): string =>
  dashboardUrl(
    `/approve/${encodeURIComponent(vaultId)}/${encodeURIComponent(sessionId)}`,
  );
