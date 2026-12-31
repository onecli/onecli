import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { agentSkillAddresses, renderAgentSkill } from "../skills/agent-skill";
import {
  SKILL_FILES,
  SKILL_FILE_NAMES,
  type SkillFileName,
} from "../skills/gateway-skill";
import { errorJson, errorResponse } from "./errors";
import { v2Route } from "./route";

const MARKDOWN = "text/markdown; charset=utf-8";

export const skillRoute = v2Route({
  method: "get",
  path: "/skill",
  auth: "none",
  summary: "The OneCLI skill for agents",
  description:
    "A short markdown page that tells an agent what OneCLI is, how to set it up, how to call an API through the gateway, how to ask its person for an app, and what to do when a call is held. Needs no credential. The same text for every caller of one deployment: the addresses in it are that deployment's own.",
  responses: {
    200: {
      description: "The page, as markdown.",
      content: { "text/markdown": { schema: z.string() } },
    },
  },
});

export const skillFileRoute = v2Route({
  method: "get",
  path: "/skill/{file}",
  auth: "none",
  summary: "A file of the OneCLI skill",
  description:
    "One of the files the skill's page names, as markdown: what an agent reads when it needs more than the page (calling under onecli run, placeholders for a tool that wants a key, writes a person approves, the gateway's refusals, a service with no built-in app). Needs no credential. The same text for every caller, on every deployment.",
  request: {
    params: z.object({
      file: z
        .string()
        .min(1)
        .max(64)
        .openapi({
          param: { name: "file", in: "path" },
          description: "The file's name, as the page gives it.",
          enum: [...SKILL_FILE_NAMES],
        }),
    }),
  },
  responses: {
    200: {
      description: "The file, as markdown.",
      content: { "text/markdown": { schema: z.string() } },
    },
    404: errorJson("The skill has no file of that name."),
  },
});

const isSkillFile = (name: string): name is SkillFileName =>
  Object.hasOwn(SKILL_FILES, name);

/**
 * `GET /v2/skill` and `GET /v2/skill/{file}`. They read nothing stored.
 * The page's addresses are the deployment's settings. A file names none.
 */
export const registerSkillRoutes = (app: OpenAPIHono<ApiEnv>): void => {
  app.openapi(skillRoute, (c) =>
    c.body(renderAgentSkill(agentSkillAddresses()), 200, {
      "Content-Type": MARKDOWN,
    }),
  );

  app.openapi(skillFileRoute, (c) => {
    const { file } = c.req.valid("param");
    if (!isSkillFile(file)) {
      return errorResponse(
        c,
        "not_found",
        "The skill has no file of that name.",
      );
    }
    return c.body(SKILL_FILES[file], 200, { "Content-Type": MARKDOWN });
  });
};
