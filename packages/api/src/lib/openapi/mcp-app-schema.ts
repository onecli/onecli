import { z } from "@hono/zod-openapi";
import { MCP_APP_IDS } from "../../mcp/apps";

/**
 * A chat app that connects over MCP, as `/v2` answers name it. Shared by
 * the routes that show one: a session's starter, the organization's
 * switches and a sign-in waiting for approval.
 */

export const mcpAppIdSchema = z.enum(MCP_APP_IDS).openapi({
  description:
    "Which chat app. other: an app OneCLI does not know, named by the host of its client id.",
});

export const mcpAppLabelSchema = z
  .object({
    id: mcpAppIdSchema,
    name: z.string().openapi({
      description:
        "The app's name. For other: the host of its client id, the one thing about it that is proved.",
    }),
  })
  .openapi("McpApp");
