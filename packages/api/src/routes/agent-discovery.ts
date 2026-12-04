import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { ApiEnv } from "../types";
import {
  AUTH_MD_PATH,
  PROTECTED_RESOURCE_PATH,
  authHelpLink,
  authMdOrigins,
  protectedResourceMetadata,
  renderAuthMd,
  wwwAuthenticate,
} from "../lib/agent-auth-discovery";

const CACHE = "public, max-age=300";

/**
 * The agent's way in, on the API's root beside `/v1` and `/v2`: `auth.md`
 * and its RFC 9728 metadata. No credential, no stored read, nothing from
 * the request: the same answer for every caller of this instance.
 */
export const agentDiscoveryRoutes = () => {
  const app = new Hono<ApiEnv>();

  app.get(AUTH_MD_PATH, (c) =>
    c.body(renderAuthMd(authMdOrigins()), 200, {
      "Content-Type": "text/markdown; charset=utf-8",
      "Cache-Control": CACHE,
    }),
  );

  app.get(PROTECTED_RESOURCE_PATH, (c) => {
    c.header("Cache-Control", CACHE);
    return c.json(protectedResourceMetadata(authMdOrigins().api), 200);
  });

  return app;
};

/**
 * On every 401 of the API: `WWW-Authenticate` names the protected resource
 * metadata (RFC 9728 §5.1) and `Link` names `auth.md`, so an agent with no
 * credential learns where to get one. The same headers for every 401, so
 * they say nothing about the credential that was sent. A route that sets
 * its own `WWW-Authenticate` keeps it.
 */
export const authDiscoveryHeaders = createMiddleware<ApiEnv>(
  async (c, next) => {
    await next();
    if (c.res.status !== 401) return;
    if (c.res.headers.has("WWW-Authenticate")) return;
    c.header("WWW-Authenticate", wwwAuthenticate());
    const link = authHelpLink();
    if (link !== null) c.header("Link", link, { append: true });
  },
);
