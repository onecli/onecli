import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  AGENT_ITEM_STATES,
  getAgentSelf,
  listAgentItems,
} from "../../services/agent-self-service";
import type { AgentItem } from "../../services/agent-self-service";
import { ITEM_KINDS } from "../../services/item-service";
import { TOOL_CLASSES } from "../../services/permission-service";
import { CHECK_DECISIONS, checkWithGateway } from "../gateway-check";
import { decodeCursor, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, errorResponse } from "./errors";
import { v2Route } from "./route";
import { gatewaySchema } from "./agents";

/**
 * `/v2/agents/me`: what an agent reads about itself, with its own
 * credential. Who it is, the items of its one vault with what each
 * allows, and what would happen to one call. No call takes a vault or an
 * agent from the request: both come from the credential. Never a value.
 */

export const agentSelfSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    vault: z.object({ id: z.string(), name: z.string() }).openapi({
      description: "The one vault this agent draws from.",
    }),
    runtime: z.string().nullable().openapi({
      description: "What the agent runs on. null: not known.",
    }),
    provider: z.string().nullable().openapi({
      description:
        "The agent's provider: a short lowercase label. It never decides access. null: not known.",
    }),
    expiresAt: z.string().nullable().openapi({
      description:
        "ISO 8601. When this access stops by itself. null: it stops only when the agent is disconnected.",
    }),
    gateway: gatewaySchema,
  })
  .openapi("AgentSelf");

export const agentItemSchema = z
  .object({
    id: z.string(),
    kind: z.enum(ITEM_KINDS),
    name: z.string(),
    service: z.string().nullable().openapi({
      description:
        "The app or LLM provider, for example github or anthropic. null for a plain API key.",
    }),
    hosts: z.array(z.string()).openapi({
      description: "The hosts the gateway uses this item for.",
    }),
    allows: z.array(z.enum(TOOL_CLASSES)).openapi({
      description:
        "What you may do with the item: read, write, both, or nothing (empty).",
    }),
    needsApproval: z.boolean().openapi({
      description:
        "Some of what it allows waits for a person to approve the call.",
    }),
    state: z.enum(AGENT_ITEM_STATES).openapi({
      description:
        "working, needs_reconnecting (a person must connect it again) or expired.",
    }),
    example: z.string().nullable().openapi({
      description:
        "A ready call through the gateway, with your access named by its variable. null when the item names no single host.",
    }),
  })
  .openapi("AgentItem");

export const getAgentSelfRoute = v2Route({
  method: "get",
  path: "/agents/me",
  auth: "agent",
  summary: "Read who you are, as an agent",
  description:
    "The calling agent: its name, its one vault and where it sends its calls. Called with the agent's own access only.",
  responses: {
    200: {
      description: "You.",
      content: { "application/json": { schema: agentSelfSchema } },
    },
    404: errorJson("This agent is gone."),
  },
});

export const listAgentItemsRoute = v2Route({
  method: "get",
  path: "/agents/me/items",
  auth: "agent",
  summary: "List what you can use, as an agent",
  description:
    "The items of the calling agent's own vault, and the organization items shared with that vault, newest first, with what each allows. Never a value, and nothing derived from one.",
  request: { query: pageQuerySchema },
  responses: {
    200: {
      description: "One page of items.",
      content: { "application/json": { schema: pageSchema(agentItemSchema) } },
    },
  },
});

export const agentCheckBodySchema = z
  .object({
    method: z
      .string()
      .regex(/^[A-Za-z]{1,16}$/, "Use an HTTP method, for example GET.")
      .openapi({ description: "The HTTP method of the call you plan." }),
    url: z
      .string()
      .max(8192)
      // Case-insensitive by hand: an OpenAPI pattern cannot carry a flag
      // (see `pattern-flags.ts`).
      .regex(
        /^[hH][tT][tT][pP][sS]?:\/\/[^\s/?#]+/,
        "Use a full http or https address.",
      )
      .openapi({ description: "The full address of the call you plan." }),
  })
  .openapi("AgentCheckRequest");

export const agentCheckSchema = z
  .object({
    decision: z.enum(CHECK_DECISIONS).openapi({
      description:
        "allowed: it would be sent with your item. blocked: it would be refused, by a rule, by no rule allowing it, by a usage limit, because the app is not available to your vault or your connection may not reach it, or because it is plain http and would carry a credential. reason says which. needs_approval: a person must approve it first. no_item: nothing of yours serves it, so it would be sent with no credential. destination_refused: the gateway does not send there.",
    }),
    item: z.object({ id: z.string() }).nullable().openapi({
      description:
        "The item the call would use, by its id in your list of items. null: none.",
    }),
    rule: z
      .object({
        id: z.string().nullable().openapi({
          description: "null for a rule set above your vault.",
        }),
        name: z.string(),
      })
      .nullable()
      .openapi({
        description:
          "The rule that decided. null: no rule did, or the rule is set above your vault and does not block.",
      }),
    reason: z.string().openapi({
      description:
        "The decision in words, with what it could not take into account.",
    }),
    code: z.string().nullable().openapi({
      description:
        "Set when a usage limit refuses the call: the error code the call itself would be answered with. null: no usage limit refuses it.",
    }),
  })
  .openapi("AgentCheck");

export const agentCheckUnknownSchema = z
  .object({
    decision: z.literal("unknown"),
    reason: z.string(),
  })
  .openapi("AgentCheckUnknown");

export const checkAgentCallRoute = v2Route({
  method: "post",
  path: "/agents/me/check",
  auth: "agent",
  // The answer is only true when it is asked: a stored one is never replayed.
  idempotency: "refuse",
  summary: "Ask what would happen to a call, as an agent",
  description:
    "What the gateway would decide for one call of yours, with nothing sent. It is advice: the call itself is decided again when you make it. It reads no credential, counts against no rate limit of your rules and no usage, and cannot see the call's body.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: agentCheckBodySchema } },
    },
  },
  responses: {
    200: {
      description: "What would happen.",
      content: { "application/json": { schema: agentCheckSchema } },
    },
    429: errorJson("Too many checks. Wait for Retry-After seconds."),
    503: {
      description: "The gateway could not decide. Never read this as allowed.",
      content: { "application/json": { schema: agentCheckUnknownSchema } },
    },
  },
});

const toWire = (item: AgentItem): z.infer<typeof agentItemSchema> => ({
  id: item.id,
  kind: item.kind,
  name: item.name,
  service: item.service,
  hosts: item.hosts,
  allows: item.allows,
  needsApproval: item.needsApproval,
  state: item.state,
  example: item.example,
});

/**
 * Mounts `/agents/me` on the `/v2` app. It must be mounted before the
 * routes of `/agents/{id}`: `me` is a fixed word here, never an agent's id.
 */
export const registerAgentSelfRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(getAgentSelfRoute, async (c) => {
    const self = await getAgentSelf(c.get("agent"));
    return c.json(
      {
        id: self.id,
        name: self.name,
        vault: { id: self.vault.id, name: self.vault.name },
        runtime: self.runtime,
        provider: self.provider,
        expiresAt: self.expiresAt?.toISOString() ?? null,
        gateway: {
          address: self.gateway.address,
          scheme: self.gateway.scheme,
        },
      },
      200,
    );
  });

  app.openapi(listAgentItemsRoute, async (c) => {
    const agent = c.get("agent");
    const query = c.req.valid("query");
    // The cursor is tied to this organization and this vault, so one made
    // for another agent's list is refused.
    const scope = {
      list: "agent_items",
      organizationId: agent.organizationId,
      filters: { vault: agent.vaultId },
    };
    const after = query.cursor ? decodeCursor(query.cursor, scope) : null;
    const rows = await listAgentItems(agent, { after, take: query.limit + 1 });
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(checkAgentCallRoute, async (c) => {
    // Who is asking comes from the credential alone. The body names the
    // call and nothing else.
    const agent = c.get("agent");
    const body = c.req.valid("json");
    const result = await checkWithGateway({
      organizationId: agent.organizationId,
      agentId: agent.agentId,
      method: body.method.toUpperCase(),
      url: body.url,
    });
    if (result.kind === "invalid") {
      return errorResponse(
        c,
        "validation_failed",
        "The request is not valid.",
        [
          {
            field: "url",
            issue: "invalid",
            message: "Use a full http or https address.",
          },
        ],
      );
    }
    if (result.kind === "throttled") {
      c.header("Retry-After", String(result.retryAfterSeconds));
      return errorResponse(
        c,
        "rate_limited",
        "Too many checks. Try again shortly.",
      );
    }
    if (result.kind === "unknown") {
      return c.json({ decision: "unknown", reason: result.reason }, 503);
    }
    return c.json(
      {
        decision: result.decision,
        item: result.itemId === null ? null : { id: result.itemId },
        rule: result.rule,
        reason: result.reason,
        code: result.code,
      },
      200,
    );
  });
};
