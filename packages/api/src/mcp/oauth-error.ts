import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";

/**
 * The error answer of the sign-in endpoints and of the MCP endpoint's door,
 * in OAuth's own shape (RFC 6749 §5.2, RFC 6750 §3.1): a chat app reads
 * `error` to decide what to do, and may show `error_description`. Never
 * stored by a cache.
 */

export type OAuthErrorCode =
  | "invalid_request"
  | "invalid_grant"
  | "invalid_target"
  | "invalid_token"
  | "access_denied"
  | "unsupported_grant_type"
  | "unsupported_response_type"
  | "temporarily_unavailable"
  | "server_error";

export const oauthError = (
  c: Context,
  error: OAuthErrorCode,
  description: string,
  status: ContentfulStatusCode = 400,
) => {
  c.header("Cache-Control", "no-store");
  return c.json({ error, error_description: description }, status);
};
