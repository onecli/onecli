import { Hono } from "hono";
import type { ApiEnv } from "../types";
import { agentSessionOrPersonAuth } from "../middleware/auth";
import { getGatewaySkill } from "../lib/skills/gateway-skill";

export const skillRoutes = () => {
  const app = new Hono<ApiEnv>();
  // The text an agent reads: its session's token opens it, and so does a
  // person's key or sign-in, with no vault named.
  app.use("*", agentSessionOrPersonAuth());

  // GET /skill/gateway?agent_framework=<name>
  app.get("/gateway", (c) => {
    const agent = c.req.query("agent_framework")?.toLowerCase();
    return c.body(getGatewaySkill(agent), 200, {
      "Content-Type": "text/markdown; charset=utf-8",
    });
  });

  return app;
};
