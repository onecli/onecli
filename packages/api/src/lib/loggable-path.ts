/**
 * A request path safe to log. Retired agent webhook URLs (`/v1/hooks/<token>`)
 * carried their credential in the path; external senders may still post to
 * them, so the token never reaches a log line even though the route is gone.
 * The api-server's legacy `/api/*` alias rewrites onto `/v1/*`, but the
 * request logger sees the ORIGINAL path, so both spellings are redacted.
 */
const HOOK_PATH = /^(\/(?:v1|api)\/hooks\/).+/;

export const loggablePath = (path: string): string =>
  path.replace(HOOK_PATH, "$1[redacted]");
