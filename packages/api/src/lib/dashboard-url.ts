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
