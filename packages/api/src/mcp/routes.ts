import { Hono } from "hono";
import type { Context } from "hono";
import {
  MCP_PREFIX,
  OAUTH_AUTHORIZATION_SERVER_PATH,
  OAUTH_PROTECTED_RESOURCE_PREFIX,
} from "../lib/api-surface";
import { logger } from "../lib/logger";
import type { ApiEnv } from "../types";
import {
  MCP_AUTHORIZE_PATH,
  MCP_TOKEN_PATH,
  MCP_VAULT_ROUTE,
  authorizationServerDocument,
  protectedResourceDocument,
} from "./addresses";
import { authorize } from "./authorize";
import { mcpEndpoint } from "./endpoint";
import { oauthError } from "./oauth-error";
import { mcpServing } from "./server";
import { token } from "./token";

/** The documents say only what the deployment's settings do. */
const DOCUMENT_CACHE = "public, max-age=300";

const document = (c: Context, body: object) => {
  c.header("Cache-Control", DOCUMENT_CACHE);
  return c.json(body, 200);
};

/**
 * Chat apps over MCP, on the api's root beside `/v1` and `/v2`: the
 * endpoint a chat app calls (the main one and each vault's own), the
 * sign-in that gives it a token (OAuth 2.1 with PKCE), and the two
 * documents an app finds them by. `version`: this api's own, told to apps.
 */
export const mcpRoutes = (version?: string) => {
  const app = new Hono<ApiEnv>();
  const endpoint = mcpEndpoint(mcpServing(version ?? "unknown"));

  app.onError((err, c) => {
    logger.error({ err }, "unhandled mcp error");
    return oauthError(c, "server_error", "An unexpected error occurred.", 500);
  });

  app.get(OAUTH_AUTHORIZATION_SERVER_PATH, (c) =>
    document(c, authorizationServerDocument()),
  );
  app.get(`${OAUTH_PROTECTED_RESOURCE_PREFIX}${MCP_PREFIX}`, (c) =>
    document(c, protectedResourceDocument(null)),
  );
  app.get(`${OAUTH_PROTECTED_RESOURCE_PREFIX}${MCP_VAULT_ROUTE}`, (c) =>
    document(c, protectedResourceDocument(c.req.param("vaultId"))),
  );

  app.get(MCP_AUTHORIZE_PATH, authorize);
  app.post(MCP_TOKEN_PATH, token);

  // Every MCP message is a POST. The stream a GET would open and the
  // session a DELETE would end do not exist: nothing is kept between
  // requests (`server.ts`). An address with `/` at its end is the same
  // endpoint, as `readMcpResource` reads it.
  for (const endpointPath of [MCP_PREFIX, MCP_VAULT_ROUTE]) {
    for (const path of [endpointPath, `${endpointPath}/`]) {
      app.post(path, endpoint);
      app.all(path, (c) => {
        c.header("Allow", "POST");
        return oauthError(c, "invalid_request", "Use POST.", 405);
      });
    }
  }

  return app;
};
