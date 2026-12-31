import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { listMcpApps, setMcpAppAllowed } from "../../services/mcp-app-service";
import { pageSchema } from "./cursor";
import { errorJson } from "./errors";
import { mcpAppIdSchema } from "./mcp-app-schema";
import { v2Route } from "./route";

/**
 * `/v2/org/mcp-apps`: which chat apps may connect to the organization's
 * vaults over MCP, one switch an app. Every member reads them, since the
 * page that approves a connection says why one is refused. An admin
 * changes them.
 *
 * The organization is always the one of the caller's credential.
 */

/** The organization is named by the credential, never a vault in a header. */
const ORG_AUTH = { requireWorkspace: false } as const;

export const orgMcpAppSchema = z
  .object({
    id: mcpAppIdSchema,
    name: z.string().openapi({
      description: "The app's name. For other: Other apps.",
    }),
    allowed: z.boolean().openapi({
      description: "Whether the app may connect to this organization's vaults.",
    }),
  })
  .openapi("OrgMcpApp");

export type OrgMcpApp = z.infer<typeof orgMcpAppSchema>;

export const orgMcpAppChangeSchema = orgMcpAppSchema
  .extend({
    endedSessionCount: z.number().int().openapi({
      description:
        "Agent sessions the app had started that this change ended. 0 when the app was turned on, or was off already.",
    }),
  })
  .openapi("OrgMcpAppChange");

export type OrgMcpAppChange = z.infer<typeof orgMcpAppChangeSchema>;

export const orgMcpAppBodySchema = z
  .strictObject({ allowed: z.boolean() })
  .openapi("OrgMcpAppSwitch");

const appParams = z.object({
  id: mcpAppIdSchema.openapi({ param: { name: "id", in: "path" } }),
});

export const listOrgMcpAppsRoute = v2Route({
  method: "get",
  path: "/org/mcp-apps",
  auth: "user",
  authOptions: ORG_AUTH,
  summary: "List the chat apps that may connect over MCP",
  description:
    "Every chat app OneCLI knows over MCP, and other for the rest, each with whether it may connect to this organization's vaults. In one page.",
  responses: {
    200: {
      description: "Every app and its switch.",
      content: { "application/json": { schema: pageSchema(orgMcpAppSchema) } },
    },
  },
});

export const setOrgMcpAppRoute = v2Route({
  method: "patch",
  path: "/org/mcp-apps/{id}",
  auth: "user",
  authOptions: ORG_AUTH,
  role: "admin",
  summary: "Let a chat app connect over MCP, or stop it",
  description:
    "Turns one chat app on or off for the organization. Admins only. Turning an app off ends every agent session it started in the organization: those connections stop at once, and each person has to connect the app again after it is turned back on.",
  request: {
    params: appParams,
    body: {
      required: true,
      content: { "application/json": { schema: orgMcpAppBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The app's switch, and how many sessions the change ended.",
      content: { "application/json": { schema: orgMcpAppChangeSchema } },
    },
    403: errorJson("Only an admin can change which apps may connect."),
  },
});

export const registerOrgMcpAppRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listOrgMcpAppsRoute, async (c) => {
    const data = await listMcpApps(c.get("auth").organizationId);
    return c.json({ data, nextCursor: null }, 200);
  });

  app.openapi(setOrgMcpAppRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { allowed } = c.req.valid("json");
    return c.json(await setMcpAppAllowed(c.get("auth"), id, allowed), 200);
  });
};
