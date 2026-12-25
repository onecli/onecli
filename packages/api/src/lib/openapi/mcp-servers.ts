import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { prepareMcpServer } from "../../services/mcp-server-service";
import { assertVaultAccess } from "../../services/vault-service";
import { getApiCallbackOrigin } from "../request-origin";
import { errorJson, idParams } from "./errors";
import { v2Route } from "./route";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/vaults/{id}/mcp-servers`: making a remote MCP server ready to sign in
 * to, from its URL. The sign-in itself is the browser's, on the server's own
 * page (`/v1/apps/remote-mcp/authorize`), and the service exists only once
 * it finishes.
 */

export const mcpServerSchema = z
  .object({
    id: z.string().openapi({
      description:
        "The server's id in this vault. The sign-in is started with it.",
    }),
    url: z.string().openapi({
      description:
        "The server's URL as OneCLI keeps it. A token is only ever sent to this URL and paths under it.",
    }),
  })
  .openapi("McpServer");

export type McpServer = z.infer<typeof mcpServerSchema>;

export const prepareMcpServerBodySchema = z
  .strictObject({
    url: z.string().min(1).max(2048).openapi({
      description:
        "The MCP server's URL: https, a public host name, the default port, no query.",
      example: "https://mcp.example.com/mcp",
    }),
  })
  .openapi("McpServerPrepare");

export const prepareMcpServerRoute = v2Route({
  method: "post",
  path: "/vaults/{id}/mcp-servers",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Make a remote MCP server ready to sign in to",
  description:
    "Reads the URL, asks the server how to sign in (OAuth discovery), and registers OneCLI there as a client. Nothing is connected yet: a person then signs in on the server's own page, and the service appears in the vault when that finishes. Sending a URL again registers a new client. Audited as a change of an app's configuration.",
  request: {
    params: idParams("The vault's id."),
    body: {
      required: true,
      content: { "application/json": { schema: prepareMcpServerBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The server, ready to sign in to.",
      content: { "application/json": { schema: mcpServerSchema } },
    },
    400: errorJson("Not a URL OneCLI connects."),
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
    409: errorJson(
      "The host is one of OneCLI's own apps: connect it from the list of apps.",
    ),
    422: errorJson(
      "Not valid, or the server could not be reached, does not sign in with OAuth and PKCE, or does not let OneCLI register itself.",
    ),
  },
});

export const registerMcpServerRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(prepareMcpServerRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const { url } = c.req.valid("json");
    await assertVaultAccess(auth, id);
    // The row and its audit record commit together (`prepareMcpServer`).
    const { server } = await prepareMcpServer({
      vaultId: id,
      url,
      apiOrigin: getApiCallbackOrigin(c.req.raw),
      actor: { userId: auth.userId, userEmail: auth.userEmail },
    });
    return c.json({ id: server.id, url: server.url }, 200);
  });
};
