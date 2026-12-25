import { z } from "@hono/zod-openapi";
import { createV2Router, registerSecuritySchemes, v2Route } from "./route";
import { mountBuildRoutes } from "./build-routes";
import type { BuildV2Routes } from "./build-routes";
import { registerKeyRoutes } from "./keys";
import { registerMachineRoutes } from "./machines";
import { registerDeviceRoutes } from "./devices";
import { registerMeRoutes } from "./me";
import { registerVaultRoutes } from "./vaults";
import { registerServiceRoutes } from "./services";
import { registerConnectFieldRoutes } from "./connect-fields";
import { registerLlmKeyOrderRoutes } from "./llm-key-order";
import { registerLlmKeyRestRoutes } from "./llm-key-rests";
import { registerAppRoutes } from "./apps";
import { registerActivityRoutes } from "./activity";
import { registerUsageRoutes } from "./usage";
import { registerCountsRoutes } from "./counts";
import { registerChangeRoutes } from "./changes";
import { registerApprovalRoutes } from "./approvals";
import { registerSourceRoutes } from "./sources";
import { registerOrgAppRoutes } from "./org-apps";
import { registerOrgRuleRoutes } from "./org-rules";
import { registerSkillRoutes } from "./skill";
import { registerAuditRoutes } from "./audit";
import { registerOrgRoutes } from "./org";
import { registerOrgLogoRoutes } from "./org-logo";
import { registerOrgMcpAppRoutes } from "./org-mcp-apps";
import { registerMcpAuthorizationRoutes } from "./mcp-authorizations";
import { registerMcpServerRoutes } from "./mcp-servers";
import { registerVaultLogoRoutes } from "./vault-logo";
import { registerAgentSessionRoutes } from "./agent-sessions";
import { registerAgentSessionSelfRoutes } from "./agent-sessions-me";
import { registerSignupRoutes } from "./signups";

export const healthBodySchema = z
  .object({
    status: z.literal("ok"),
    version: z.string().openapi({ description: "The server's version." }),
    timestamp: z.string().openapi({ description: "Server time, ISO 8601." }),
  })
  .openapi("Health");

export const healthRoute = v2Route({
  method: "get",
  path: "/health",
  auth: "none",
  summary: "Health check",
  description: "Answers when the API is up. Needs no credential.",
  responses: {
    200: {
      description: "The API is up.",
      content: { "application/json": { schema: healthBodySchema } },
    },
  },
});

export interface V2AppOptions {
  version?: string;
  /**
   * `/v2` routes this build adds to the shared ones. No value: none. The
   * OpenAPI file never passes one, so it describes the shared routes only.
   */
  routes?: BuildV2Routes;
}

/**
 * The shared `/v2` app. Every route goes through `app.openapi`, so the
 * OpenAPI file describes all of them. Mounted at `/v2` by `createApiApp`.
 */
export const createV2App = (options?: V2AppOptions) => {
  const app = createV2Router();
  registerSecuritySchemes(app);
  registerKeyRoutes(app);
  registerMachineRoutes(app);
  registerMeRoutes(app);
  registerDeviceRoutes(app);
  registerVaultRoutes(app);
  registerServiceRoutes(app);
  registerConnectFieldRoutes(app);
  registerLlmKeyOrderRoutes(app);
  registerLlmKeyRestRoutes(app);
  // Before the session routes: `/agent-sessions/me` must never read as
  // `/agent-sessions/{id}`.
  registerAgentSessionSelfRoutes(app);
  registerAgentSessionRoutes(app);
  registerSignupRoutes(app);
  registerAppRoutes(app);
  registerActivityRoutes(app);
  registerUsageRoutes(app);
  registerCountsRoutes(app);
  registerChangeRoutes(app);
  registerApprovalRoutes(app);
  registerSourceRoutes(app);
  registerOrgAppRoutes(app);
  registerOrgRuleRoutes(app);
  registerSkillRoutes(app);
  registerAuditRoutes(app);
  registerOrgRoutes(app);
  registerOrgLogoRoutes(app);
  registerOrgMcpAppRoutes(app);
  registerMcpAuthorizationRoutes(app);
  registerMcpServerRoutes(app);
  registerVaultLogoRoutes(app);

  app.openapi(healthRoute, (c) =>
    c.json(
      {
        status: "ok" as const,
        version: options?.version ?? "unknown",
        timestamp: new Date().toISOString(),
      },
      200,
    ),
  );

  // Last, so every shared route is already there to be checked against.
  if (options?.routes) mountBuildRoutes(app, options.routes);

  return app;
};
