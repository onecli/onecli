import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { agentSkillAddresses, renderAgentSkill } from "../skills/agent-skill";
import { v2Route } from "./route";

const MARKDOWN = "text/markdown; charset=utf-8";

export const skillRoute = v2Route({
  method: "get",
  path: "/skill",
  auth: "none",
  summary: "The OneCLI skill for agents",
  description:
    "A short markdown page that tells an agent what OneCLI is, how to connect, how to call an API through the gateway, and what to do when a call is held. Needs no credential. The same text for every caller of one deployment: the addresses in it are that deployment's own.",
  responses: {
    200: {
      description: "The page, as markdown.",
      content: { "text/markdown": { schema: z.string() } },
    },
  },
});

/**
 * `GET /v2/skill`. It reads nothing from the request and nothing stored:
 * the addresses in the page are the deployment's settings.
 */
export const registerSkillRoutes = (app: OpenAPIHono<ApiEnv>): void => {
  app.openapi(skillRoute, (c) =>
    c.body(renderAgentSkill(agentSkillAddresses()), 200, {
      "Content-Type": MARKDOWN,
    }),
  );
};
