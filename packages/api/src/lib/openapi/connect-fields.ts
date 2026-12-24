import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  getOrgConnectionConnectFields,
  getServiceConnectFields,
} from "../../services/connect-fields-service";
import { errorJson, idParams } from "./errors";
import { v2Route } from "./route";
import { VAULT_AUTH } from "./vaults";

/**
 * What a connected app's connect form starts from when it is connected
 * again, for the connect window. Never a secret: the fields an app marks to
 * be filled in again are public ids and settings (an AWS access key id, its
 * region), and a secret field is never among them.
 */

export const connectFieldsSchema = z
  .object({
    fields: z.record(z.string(), z.string()).openapi({
      description:
        "The form's field names with what the connection holds for them, for example accessKeyId and region. Only fields the app fills in again, and never a secret one. Empty for a key, and for an app with no such field.",
    }),
  })
  .openapi("ConnectFields");

export const getServiceConnectFieldsRoute = v2Route({
  method: "get",
  path: "/services/{id}/connect-fields",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read what a service's connect form starts from",
  description:
    "The values a connected app's form is filled with when it is connected again, in a vault you can use. Never a secret.",
  request: { params: idParams("The service's id.") },
  responses: {
    200: {
      description: "The form's starting values.",
      content: { "application/json": { schema: connectFieldsSchema } },
    },
    403: errorJson("You cannot use this service's vault."),
    404: errorJson("No such service in this organization."),
  },
});

/**
 * The organization's own connections name no vault. A session only: a key
 * is refused, whatever it reaches, as on the organization's connect.
 */
const ORG_CONNECTION_AUTH = { requireWorkspace: false, keys: false } as const;

export const getOrgConnectionConnectFieldsRoute = v2Route({
  method: "get",
  path: "/org/connections/{id}/connect-fields",
  auth: "user",
  authOptions: ORG_CONNECTION_AUTH,
  role: "admin",
  summary: "Read what an organization connection's connect form starts from",
  description:
    "The values the form of an app connected for the whole organization is filled with when it is connected again. For an admin or the owner, signed in and not using a key. Never a secret.",
  request: { params: idParams("The connection's id.") },
  responses: {
    200: {
      description: "The form's starting values.",
      content: { "application/json": { schema: connectFieldsSchema } },
    },
    404: errorJson("No such connection in this organization."),
  },
});

export const registerConnectFieldRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(getServiceConnectFieldsRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(
      { fields: await getServiceConnectFields(c.get("auth"), id) },
      200,
    );
  });

  app.openapi(getOrgConnectionConnectFieldsRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(
      {
        fields: await getOrgConnectionConnectFields(
          c.get("auth").organizationId,
          id,
        ),
      },
      200,
    );
  });
};
