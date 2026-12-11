import { noRequestsClosedYet } from "../../services/access-request-expiry";
import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { getApp, getApps } from "../../apps/registry";
import { groupOf, oauthClientGroupName } from "../../apps/oauth/groups";
import { resolveEnvAppCredentials } from "../../apps/resolve-credentials";
import type { AppDefinition, OAuthConfigField } from "../../apps/types";
import {
  countAppConfigDependents,
  deleteAppConfig,
  getAppConfig,
  listOrgAppConfigStates,
  upsertAppConfig,
} from "../../services/app-config-service";
import type { AppConfigState } from "../../services/app-config-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAudit,
} from "../../services/audit-service";
import { ServiceError } from "../../services/errors";
import { pageSchema } from "./cursor";
import { v2Route } from "./route";
import { errorJson } from "./errors";

/**
 * `/v2/org/apps`: the apps an organization can bring its own OAuth app for,
 * and `/v2/org/apps/{provider}`: the organization's own OAuth app for one
 * of them. The settings an organization saves so its connections are made
 * with its own client, not the platform's.
 *
 * The organization is always the one of the caller's credential. The client
 * secret is written and never read: an answer says only whether one is
 * stored. The list answers no saved setting at all, secret or not.
 */

/** The organization is named by the credential, never a vault in a header. */
const ORG_AUTH = { requireWorkspace: false } as const;

/** Changing the organization's client disconnects accounts: not for every member. */
const ORG_APP_ROLE = "admin";

const FIELD_MAX = 16_384;
const FIELDS_MAX = 20;

const providerParams = z.object({
  provider: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "provider", in: "path" },
      description: "The app's id, for example github.",
    }),
});

export const orgAppSchema = z
  .object({
    provider: z.string(),
    configured: z.boolean().openapi({
      description: "Whether the organization saved settings for this app.",
    }),
    enabled: z.boolean(),
    settings: z.record(z.string(), z.string()).openapi({
      description:
        "The settings that are not secret, by field name. For example the client id.",
    }),
    hasClientSecret: z.boolean().openapi({
      description: "Whether a secret is stored. The secret is never answered.",
    }),
    dependents: z
      .object({
        orgConnections: z.number().int(),
        vaultConnections: z.number().int(),
      })
      .openapi({
        description:
          "The connected accounts a change or a removal would disconnect.",
      }),
  })
  .openapi("OrgApp");

export const orgAppBodySchema = z
  .object({
    fields: z
      .record(z.string().min(1).max(64), z.string().max(FIELD_MAX))
      .refine((fields) => Object.keys(fields).length <= FIELDS_MAX, {
        message: `At most ${FIELDS_MAX} fields.`,
      })
      .openapi({
        description:
          "The app's settings by field name, as the app declares them. A secret field left out or empty keeps the stored secret.",
      }),
  })
  .strict()
  .openapi("OrgAppBody");

const orgAppFieldSchema = z
  .object({
    name: z.string().openapi({
      description: "The key of this field in a saved body's fields.",
    }),
    label: z.string(),
    description: z.string().nullable(),
    placeholder: z.string().nullable(),
    isSecret: z.boolean().openapi({
      description:
        "Whether the field is written and never answered, like a client secret.",
    }),
    options: z
      .array(
        z.object({
          id: z.string().openapi({
            description: "What to send for this choice when saving.",
          }),
          label: z.string(),
          warning: z.string().nullable(),
        }),
      )
      .nullable()
      .openapi({
        description:
          "The only choices this field takes. null: the field takes text.",
      }),
    defaultValue: z.string().nullable().openapi({
      description:
        "The id of the choice to start from, for a field with options.",
    }),
  })
  .openapi("OrgAppField");

export const orgAppSummarySchema = z
  .object({
    provider: z.string().openapi({
      description: "The app's id, for example github.",
    }),
    name: z.string(),
    icon: z.string().openapi({
      description:
        "A path on the dashboard's own site, for example /icons/github.svg.",
    }),
    darkIcon: z.string().nullable().openapi({
      description: "The icon for a dark background. null: use icon.",
    }),
    group: z.object({ id: z.string(), name: z.string() }).nullable().openapi({
      description:
        "Apps of one group share one OAuth app: saving it for one saves it for all of them. null: the app has its own.",
    }),
    hint: z.string().nullable().openapi({
      description: "Where to make the OAuth app, in a sentence.",
    }),
    fields: z.array(orgAppFieldSchema).openapi({
      description: "The settings the app takes. Never what was saved in them.",
    }),
    configured: z.boolean().openapi({
      description: "Whether the organization saved settings for this app.",
    }),
    enabled: z.boolean(),
    hasClientSecret: z.boolean().openapi({
      description: "Whether a secret is stored. The secret is never answered.",
    }),
    serverApp: z.boolean().openapi({
      description:
        "Whether this server has an OAuth app of its own for the app, used when the organization saved none.",
    }),
  })
  .openapi("OrgAppSummary");

/**
 * One app of the list. Built from the app's own definition and from two
 * yes or no facts about the organization's saved row: no saved setting, and
 * no server setting or its name, reaches the answer.
 */
const toOrgAppSummary = (
  app: AppDefinition,
  fields: OAuthConfigField[],
  state: AppConfigState | undefined,
): z.infer<typeof orgAppSummarySchema> => {
  const group = groupOf(app.id);
  return {
    provider: app.id,
    name: app.name,
    icon: app.icon,
    darkIcon: app.darkIcon ?? null,
    group:
      group === undefined
        ? null
        : { id: group, name: oauthClientGroupName(group) },
    hint: app.configurable?.hint ?? null,
    fields: fields.map((field) => ({
      name: field.name,
      label: field.label,
      description: field.description ?? null,
      placeholder: field.placeholder ?? null,
      isSecret: field.secret === true,
      options:
        field.options?.map((option) => ({
          id: option.value,
          label: option.label,
          warning: option.warning ?? null,
        })) ?? null,
      defaultValue: field.defaultValue ?? null,
    })),
    configured: state !== undefined,
    enabled: state?.enabled ?? false,
    hasClientSecret: state?.hasCredentials ?? false,
    serverApp: resolveEnvAppCredentials(app) !== null,
  };
};

const noSuchApp = () => new ServiceError("NOT_FOUND", "No such app.");

/** The fields an app takes for its own OAuth client. Unknown app: not found. */
const fieldsOf = (provider: string): OAuthConfigField[] => {
  const fields = getApp(provider)?.configurable?.fields;
  if (!fields) throw noSuchApp();
  return fields;
};

/**
 * What the organization saved for one app. Only the fields the app declares
 * as not secret are answered, each as text: a stored setting the app no
 * longer declares is left out.
 */
const readOrgApp = async (
  organizationId: string,
  provider: string,
  fields: OAuthConfigField[],
): Promise<z.infer<typeof orgAppSchema>> => {
  const scope = { organizationId };
  const [config, dependents] = await Promise.all([
    getAppConfig(scope, provider),
    countAppConfigDependents(scope, provider),
  ]);
  const settings: Record<string, string> = {};
  for (const field of fields) {
    if (field.secret) continue;
    const stored: unknown = config?.settings[field.name];
    if (typeof stored === "string") settings[field.name] = stored;
  }
  return {
    provider,
    configured: config !== null,
    enabled: config?.enabled ?? false,
    settings,
    hasClientSecret: config?.hasCredentials ?? false,
    dependents: {
      orgConnections: dependents.orgConnections,
      vaultConnections: dependents.workspaceConnections,
    },
  };
};

const shared = {
  auth: "user",
  authOptions: ORG_AUTH,
  role: ORG_APP_ROLE,
} as const;

export const listOrgAppsRoute = v2Route({
  ...shared,
  method: "get",
  path: "/org/apps",
  summary: "List the apps that take an OAuth app of the organization's own",
  description:
    "Every app the organization can bring its own OAuth app for: the settings it takes, whether the organization saved them, and whether this server has an OAuth app of its own. Never a saved setting. The list is short and fixed, so it comes in one page: nextCursor is always null.",
  responses: {
    200: {
      description: "Every such app.",
      content: {
        "application/json": { schema: pageSchema(orgAppSummarySchema) },
      },
    },
  },
});

export const getOrgAppRoute = v2Route({
  ...shared,
  method: "get",
  path: "/org/apps/{provider}",
  summary: "Read the organization's own app",
  description:
    "The settings the organization saved for one app, and whether a secret is stored. Never the secret.",
  request: { params: providerParams },
  responses: {
    200: {
      description: "The organization's settings for the app.",
      content: { "application/json": { schema: orgAppSchema } },
    },
    404: errorJson("No such app, or it takes no settings of its own."),
  },
});

export const putOrgAppRoute = v2Route({
  ...shared,
  method: "put",
  path: "/org/apps/{provider}",
  summary: "Save the organization's own app",
  description:
    "Saves the organization's settings for one app and turns them on. The accounts connected with the settings before are disconnected. The secret is stored and never answered.",
  request: {
    params: providerParams,
    body: {
      required: true,
      content: { "application/json": { schema: orgAppBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The saved settings. Never the secret.",
      content: { "application/json": { schema: orgAppSchema } },
    },
    404: errorJson("No such app, or it takes no settings of its own."),
  },
});

export const deleteOrgAppRoute = v2Route({
  ...shared,
  method: "delete",
  path: "/org/apps/{provider}",
  summary: "Remove the organization's own app",
  description:
    "Removes the organization's settings for one app. The accounts connected with them are disconnected.",
  request: { params: providerParams },
  responses: {
    204: { description: "Removed." },
    404: errorJson("The organization saved no settings for this app."),
  },
});

export const registerOrgAppRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listOrgAppsRoute, async (c) => {
    const auth = c.get("auth");
    // The same apps the routes below accept: the ones that take settings.
    const apps = getApps().flatMap((definition) =>
      definition.configurable
        ? [{ definition, fields: definition.configurable.fields }]
        : [],
    );
    // By the caller's organization only.
    const states = await listOrgAppConfigStates(
      auth.organizationId,
      apps.map(({ definition }) => definition.id),
    );
    const data = apps
      .map(({ definition, fields }) =>
        toOrgAppSummary(definition, fields, states.get(definition.id)),
      )
      .sort((a, b) => a.name.localeCompare(b.name, "en"));
    return c.json({ data, nextCursor: null }, 200);
  });

  app.openapi(getOrgAppRoute, async (c) => {
    const auth = c.get("auth");
    const { provider } = c.req.valid("param");
    const fields = fieldsOf(provider);
    return c.json(await readOrgApp(auth.organizationId, provider, fields), 200);
  });

  app.openapi(putOrgAppRoute, async (c) => {
    const auth = c.get("auth");
    const { provider } = c.req.valid("param");
    const body = c.req.valid("json");
    const fields = fieldsOf(provider);
    const known = new Set(fields.map((field) => field.name));
    const unknown = Object.keys(body.fields).filter((name) => !known.has(name));
    if (unknown.length > 0) {
      throw new ServiceError("UNPROCESSABLE", "This app has no such field.");
    }
    const closed = noRequestsClosedYet();
    await withAudit(
      () =>
        upsertAppConfig(
          { organizationId: auth.organizationId },
          provider,
          body.fields,
          fields,
          closed,
        ),
      (saved) => ({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.APP_CONFIG,
        source: AUDIT_SOURCE.API,
        // Ids and names only: which fields were sent, never what they held.
        metadata: {
          provider,
          scope: "organization",
          appConfigId: saved.id,
          fields: Object.keys(body.fields).sort(),
          closedRequests: closed.count,
        },
      }),
    );
    return c.json(await readOrgApp(auth.organizationId, provider, fields), 200);
  });

  app.openapi(deleteOrgAppRoute, async (c) => {
    const auth = c.get("auth");
    const { provider } = c.req.valid("param");
    // No check that the app still takes settings: what was saved can
    // always be removed. Nothing saved is the service's own not found.
    const closed = noRequestsClosedYet();
    await withAudit(
      () =>
        deleteAppConfig(
          { organizationId: auth.organizationId },
          provider,
          closed,
        ),
      () => ({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.APP_CONFIG,
        source: AUDIT_SOURCE.API,
        metadata: {
          provider,
          scope: "organization",
          closedRequests: closed.count,
        },
      }),
    );
    return c.body(null, 204);
  });
};
