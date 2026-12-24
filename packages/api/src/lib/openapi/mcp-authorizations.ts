import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  approveMcpAuthorization,
  denyMcpAuthorization,
  getMcpAuthorization,
} from "../../services/mcp-authorization-service";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import { atMostOneEnd, endOf, sessionServicesShape } from "./agent-sessions";
import { errorJson, errorResponse, idParams } from "./errors";
import { mcpAppLabelSchema } from "./mcp-app-schema";
import { mountPersonRoute } from "./person-route";
import { v2Route } from "./route";
import {
  foreignPageRefusal,
  fromForeignPage,
  neverStored,
} from "./route-guards";

/**
 * `/v2/mcp-authorizations/{id}`: a chat app's request to connect over MCP,
 * as the signed-in person who decides on it reads and answers it. The id
 * is the one in the address of the page the app sent them to. The request
 * itself is made by the app, at the MCP origin, never here.
 *
 * A signed-in session only, no key: a person decides this in a browser.
 */

export const mcpAuthorizationSchema = z
  .object({
    id: z.string(),
    app: mcpAppLabelSchema,
    claimedName: z.string().nullable().openapi({
      description:
        "The name an app OneCLI does not know gives itself. Its own claim: show it as plain text beside app.name. null for an app OneCLI knows.",
    }),
    returnHost: z.string().openapi({
      description: "The host the person is sent back to once they decide.",
    }),
    vaultId: z.string().nullable().openapi({
      description:
        "Set when the app connected to one vault's own address: it can be approved for that vault only. null: the person picks a vault.",
    }),
    expiresAt: z.string().openapi({
      description: "ISO 8601. After this the request cannot be decided.",
    }),
  })
  .openapi("McpAuthorization");

export type McpAuthorization = z.infer<typeof mcpAuthorizationSchema>;

const approveSchema = z
  .strictObject({
    decision: z.literal("approve"),
    vaultId: z.string().min(1).max(64).openapi({
      description:
        "The vault the app may use. One you can use, in the organization of this call.",
    }),
    services: sessionServicesShape.services,
    expiresIn: sessionServicesShape.expiresIn,
    expiresAt: sessionServicesShape.expiresAt,
    noExpiry: sessionServicesShape.noExpiry,
  })
  .superRefine(atMostOneEnd);

const denySchema = z.strictObject({ decision: z.literal("deny") });

export const mcpAuthorizationDecisionBodySchema = z
  .discriminatedUnion("decision", [approveSchema, denySchema])
  .openapi("McpAuthorizationDecision", {
    description:
      "approve: let the app use one vault, for the services and until the end you choose. Send at most one of expiresIn, expiresAt and noExpiry. None: 30 days. deny: refuse the app.",
  });

export type McpAuthorizationDecision = z.infer<
  typeof mcpAuthorizationDecisionBodySchema
>;

export const mcpAuthorizationDecidedSchema = z
  .object({
    redirectTo: z.string().openapi({
      description:
        "Where to send the person's browser now: the app's own return address, with the answer on it. After an approval it carries a code that works once, for a minute.",
    }),
  })
  .openapi("McpAuthorizationDecided");

export type McpAuthorizationDecided = z.infer<
  typeof mcpAuthorizationDecidedSchema
>;

const OVER = errorJson(
  "No such request: it never existed, ran out, or was decided already.",
);
const NOT_PROVEN = errorJson(
  "The app could not be checked against its own identity document. details names the reason: app_unreachable, app_invalid or return_address_not_listed.",
);

export const getMcpAuthorizationRoute = v2Route({
  method: "get",
  path: "/mcp-authorizations/{id}",
  auth: "person",
  summary: "Read a chat app's request to connect",
  description:
    "What a chat app asks for, for the signed-in person to decide on. The app's identity document is read first: a request whose return address the app does not list is refused and never shown.",
  request: { params: idParams("The request's id.") },
  responses: {
    200: {
      description: "The request.",
      content: { "application/json": { schema: mcpAuthorizationSchema } },
    },
    404: OVER,
    422: NOT_PROVEN,
  },
});

/**
 * A signed-in person only. They may name no organization, since a denial
 * needs none: the page that decides has no organization in its address.
 * An approval names the organization of the vault it picks.
 */
const DECISION_AUTH = {
  requireWorkspace: false,
  keys: false,
  requireOrganization: false,
} as const;

export const decideMcpAuthorizationRoute = v2Route({
  method: "patch",
  path: "/mcp-authorizations/{id}",
  auth: "user",
  authOptions: DECISION_AUTH,
  summary: "Approve or deny a chat app's request to connect",
  description:
    "Decides one request, once. An approval is for one vault you can use, in the organization this call names (X-Organization-Id), and starts nothing by itself: the app starts its agent session when it trades the code on redirectTo. Refused when the organization has the app turned off. A denial needs no organization.",
  request: {
    params: idParams("The request's id."),
    body: {
      required: true,
      content: {
        "application/json": { schema: mcpAuthorizationDecisionBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "Decided. Send the browser to redirectTo.",
      content: {
        "application/json": { schema: mcpAuthorizationDecidedSchema },
      },
    },
    403: errorJson(
      "You cannot use this vault, the organization has this app turned off (details: mcp_app_off), or its plan's limit on agent sessions is reached.",
    ),
    404: errorJson(
      "No such request, no such vault in this organization, or a service that is not the vault's.",
    ),
    422: errorJson(
      "Not valid, the app could not be checked, the request is for another vault's address (details: other_vault), or an approval named no organization.",
    ),
    503: errorJson("This server cannot make keys."),
  },
});

export const registerMcpAuthorizationRoutes = (app: OpenAPIHono<ApiEnv>) => {
  mountPersonRoute(app, getMcpAuthorizationRoute, async (c) => {
    const { id } = c.req.valid("param");
    const request = await getMcpAuthorization(id);
    return c.json(
      { ...request, expiresAt: request.expiresAt.toISOString() },
      200,
    );
  });

  app.openapi(decideMcpAuthorizationRoute, async (c) => {
    if (fromForeignPage(c)) return foreignPageRefusal(c);
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    neverStored(c);
    if (body.decision === "deny") {
      return c.json(await denyMcpAuthorization(id), 200);
    }
    if (c.get("unscopedPerson")) {
      return errorResponse(
        c,
        "validation_failed",
        "Name the vault's organization with X-Organization-Id.",
      );
    }
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    const decided = await approveMcpAuthorization(c.get("auth"), id, {
      vaultId: body.vaultId,
      services: body.services,
      end: endOf(body),
    });
    return c.json(decided, 200);
  });
};
