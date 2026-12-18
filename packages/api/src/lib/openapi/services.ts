import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  SERVICE_KINDS,
  SERVICE_STATES,
  assertServiceVersion,
  createKeyService,
  deleteService,
  destroyService,
  getServicePermissions,
  listServiceVersions,
  listVaultServices,
  listDeletedVaultServices,
  moveService,
  putServicePermissions,
  renameService,
  replaceServiceValue,
  restoreServiceVersion,
  restoreService,
  setServiceEnabled,
  setServicePlainHttp,
} from "../../services/service-service";
import { getServiceDetails } from "../../services/service-details-service";
import type { ServiceDetailsView } from "../../services/service-details-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAudit,
} from "../../services/audit-service";
import {
  hostPatternSchema,
  injectionFormsSchema,
} from "../../validations/secret";
import type { ServiceView } from "../../services/service-service";
import {
  PERMISSION_LEVELS,
  TOOL_CLASSES,
} from "../../services/permission-service";
import type { ServicePermissions } from "../../services/permission-service";
import { ServiceError } from "../../services/errors";
import { RETENTION_DAYS } from "../../services/service-retention-service";
import { flushGatewayCache } from "../gateway-invalidate";
import { decodeCursor, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { v2Route } from "./route";
import { callerOf } from "./caller";
import { isCallingIdentity } from "../../services/vault-service";
import { errorJson, errorResponse, idParams } from "./errors";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/vaults/{id}/services`, `/v2/services/{id}` and its permissions, and
 * their writes. Keys only: an app is connected through its sign-in flow,
 * so a create of kind app is 422.
 *
 * Never a value back: the create takes one (it is the key), and no answer
 * has a field for one. The service never loads one (`service-service.ts`).
 * `v2-zero-credentials.test.ts` walks the OpenAPI file and fails on a
 * field named like a value.
 */

const levelSchema = z.enum(PERMISSION_LEVELS).nullable().openapi({
  description:
    "allow: always allowed. ask: a person approves each call first. never, on a service: the service's credential is not given to the agent session's calls, and they are sent without it. never, on a tool: the tool is refused. A service at never with a tool above never: that tool works and every other call to the service is refused. null: not set. The gateway gives agent sessions nothing from the service until a level is set, and tells the agent permission_not_set.",
});

export const permissionSummarySchema = z
  .object({
    service: levelSchema,
    allow: z.number().int().openapi({ description: "Tools always allowed." }),
    ask: z.number().int().openapi({ description: "Tools that need approval." }),
    never: z.number().int().openapi({ description: "Tools refused." }),
  })
  .openapi("PermissionSummary");

export const serviceSchema = z
  .object({
    id: z.string(),
    vaultId: z.string(),
    kind: z.enum(SERVICE_KINDS),
    name: z.string(),
    app: z.string().nullable().openapi({
      description:
        "The app or LLM provider, for example github or anthropic. null for a plain API key.",
    }),
    hosts: z.array(z.string()).openapi({
      description: "The hosts the gateway uses this service for.",
    }),
    state: z.enum(SERVICE_STATES).openapi({
      description:
        "ready, reauth_required (the app must be signed in again) or disconnected.",
    }),
    permissionSummary: permissionSummarySchema,
    allowPlainHttp: z.boolean().openapi({
      description:
        "The gateway may send this service over plain http://. Off unless a person turns it on.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    rotatedAt: z.string().openapi({
      description:
        "ISO 8601. When the value was last set: made, given a new value, or refreshed by the gateway.",
    }),
    lastUsedAt: z.string().nullable().openapi({
      description:
        "ISO 8601. When the gateway last used it for a request, to the hour. null: never used.",
    }),
    enabled: z.boolean().openapi({
      description:
        "Off: the gateway does not use the service for any agent session, whatever its permissions say. Requests to its hosts go out with no credential.",
    }),
    version: z.number().int().openapi({
      description:
        "A key's current version, for If-Match on a change. 0 for an app, which has no versions.",
    }),
    deletedAt: z.string().nullable().openapi({
      description:
        "ISO 8601. When it was deleted. null: a live service. A deleted service is listed only with deleted=true.",
    }),
    purgeAt: z.string().nullable().openapi({
      description:
        "ISO 8601. When a deleted service is destroyed for good, unless restored first. null: a live service.",
    }),
  })
  .openapi("Service");

export const serviceDetailsSchema = serviceSchema
  .extend({
    sentAs: z.string().nullable().openapi({
      description:
        "How the gateway sends a key, the value as dots: a header, a query parameter or a path. Built from the stored config, never from the value. null: an app, or not known.",
    }),
    addedBy: z.object({ name: z.string() }).nullable().openapi({
      description:
        "Who added the key. null: an app, not known, or that person is no longer in the organization.",
    }),
  })
  .openapi("ServiceDetails");

export const serviceVersionSchema = z
  .object({
    version: z.number().int(),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    createdByUserId: z.string().nullable().openapi({
      description: "Who set it. null: that person was removed.",
    }),
    current: z.boolean(),
    hosts: z.array(z.string()),
    source: z.enum(["inline", "onepassword", "keepersecurity"]).openapi({
      description:
        "inline: a value kept here. onepassword: a 1Password reference, read when used. keepersecurity: a Keeper Secrets Manager reference, read when used.",
    }),
  })
  .openapi("ServiceVersion");

export const restoredSchema = z
  .object({
    service: serviceSchema,
    fromVersion: z.number().int(),
    version: z.number().int().openapi({ description: "The new version." }),
    restoredCreatedAt: z.string().openapi({
      description:
        "ISO 8601. When the restored version was first set. Older than the service's rotatedAt: an old value is back.",
    }),
  })
  .openapi("ServiceVersionRestored");

export const toolPermissionSchema = z
  .object({
    tool: z.string(),
    name: z.string().openapi({
      description:
        'Human label from the app\'s catalog, e.g. "Search messages". The tool id when the catalog has none.',
    }),
    description: z.string().openapi({
      description:
        "What the tool does, from the app's catalog. Empty when the catalog has none.",
    }),
    class: z.enum(TOOL_CLASSES),
    level: levelSchema,
  })
  .openapi("ToolPermission");

export const permissionsSchema = z
  .object({
    service: levelSchema,
    tools: z.array(toolPermissionSchema).openapi({
      description: "One row per tool of the app. Empty for a key.",
    }),
  })
  .openapi("ServicePermissions");

export const serviceToWire = (
  service: ServiceView,
): z.infer<typeof serviceSchema> => ({
  id: service.id,
  vaultId: service.vaultId,
  kind: service.kind,
  name: service.name,
  app: service.app,
  hosts: service.hosts,
  state: service.state,
  permissionSummary: {
    service: service.permissionSummary.service,
    allow: service.permissionSummary.allow,
    ask: service.permissionSummary.ask,
    never: service.permissionSummary.never,
  },
  allowPlainHttp: service.allowPlainHttp,
  createdAt: service.createdAt.toISOString(),
  rotatedAt: service.rotatedAt.toISOString(),
  lastUsedAt: service.lastUsedAt?.toISOString() ?? null,
  enabled: service.enabled,
  version: service.version,
  deletedAt: service.deletedAt?.toISOString() ?? null,
  purgeAt: service.deletedAt
    ? new Date(
        service.deletedAt.getTime() + RETENTION_DAYS * 24 * 60 * 60 * 1000,
      ).toISOString()
    : null,
});

const detailsToWire = (
  service: ServiceDetailsView,
): z.infer<typeof serviceDetailsSchema> => ({
  ...serviceToWire(service),
  sentAs: service.sentAs,
  addedBy: service.addedBy ? { name: service.addedBy.name } : null,
});

const permissionsToWire = (
  permissions: ServicePermissions,
): z.infer<typeof permissionsSchema> => ({
  service: permissions.service,
  tools: permissions.tools.map((t) => ({
    tool: t.tool,
    name: t.name,
    description: t.description,
    class: t.class,
    level: t.level,
  })),
});

export const listServicesRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/services",
  auth: "userOrIdentity",
  authOptions: VAULT_AUTH,
  summary: "List a vault's services",
  description:
    "The apps and keys in one vault, newest first. Never a value, and nothing derived from one. With kind, services of that kind alone. With deleted=true, the vault's deleted services instead (Recently deleted), the last deleted first. An identity reads the services of a vault it reaches, to choose them for a session, and not the deleted ones (403).",
  request: {
    params: idParams("The vault's id."),
    query: pageQuerySchema.extend({
      deleted: z.enum(["true", "false"]).optional().openapi({
        description:
          "true: list the deleted services, each restorable until its purgeAt.",
      }),
      kind: z.enum(SERVICE_KINDS).optional().openapi({
        description:
          "Only services of this kind. Not taken together with deleted=true.",
      }),
    }),
  },
  responses: {
    200: {
      description: "One page of services.",
      content: { "application/json": { schema: pageSchema(serviceSchema) } },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const getServiceRoute = v2Route({
  method: "get",
  path: "/services/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read a service",
  description:
    "One app or key in a vault you can use, with how a key is sent and who added it. Never its value.",
  request: { params: idParams("The service's id.") },
  responses: {
    200: {
      description: "The service.",
      content: { "application/json": { schema: serviceDetailsSchema } },
    },
    403: errorJson("You cannot use this service's vault."),
    404: errorJson("No such service in this organization."),
  },
});

export const getPermissionsRoute = v2Route({
  method: "get",
  path: "/services/{id}/permissions",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read what agents may do with a service",
  description:
    "The service's own switch and one level per tool. The same for every agent session on the vault that lists the service.",
  request: { params: idParams("The service's id.") },
  responses: {
    200: {
      description: "The service's permissions.",
      content: { "application/json": { schema: permissionsSchema } },
    },
    403: errorJson("You cannot use this service's vault."),
    404: errorJson("No such service in this organization."),
  },
});

const keyFields = {
  name: z.string().trim().min(1).max(255),
  value: z.string().min(1).max(10000).openapi({
    description:
      "The key itself. Stored encrypted. No answer ever carries it back.",
  }),
};

/**
 * Where an API key goes in a call. Required: the API refuses a key with no
 * place to put it (the service checks it again).
 *
 * `.meta()`, not `.openapi()`: the schema comes from `validations/secret`,
 * which the dashboard shares and which builds on plain `zod`, so the
 * `.openapi()` method may not be on it. The OpenAPI file reads `.meta()` too.
 */
const injectionField = injectionFormsSchema.meta({
  description: [
    "Where the gateway puts the key in a call. Exactly one form:",
    "",
    '- `headerName`, with an optional `valueFormat`: a header. `valueFormat` is the header\'s value with `{value}` where the key goes (`{value}` when left out). For a bearer token: `{"headerName": "Authorization", "valueFormat": "Bearer {value}"}`.',
    "- `paramName`, with an optional `paramFormat`: a query parameter, formatted the same way.",
    "- `pathTemplate`: the URL path. It starts with `/` and holds `{value}` once, for example `/bot{value}`. The agent sends any filler in that place.",
    "- `pathRegex` and `pathReplacement`: the path rewritten by a regular expression. `pathReplacement` uses `$1` for a capture and `{value}` for the key.",
  ].join("\n"),
  example: { headerName: "Authorization", valueFormat: "Bearer {value}" },
});

export const createServiceBodySchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("api_key"),
        ...keyFields,
        hostPattern: hostPatternSchema.meta({
          description:
            "The host the gateway sends the key to, for example `api.example.com`, or a wildcard such as `*.example.com`. Never a URL, a path, or a wildcard over a public suffix such as `*.com`.",
          example: "api.example.com",
        }),
        pathPattern: z.string().max(1000).optional().openapi({
          description:
            "Only calls whose path matches, for example `/v1/*` (that path and everything under it). Left out: every path on the host.",
        }),
        injectionConfig: injectionField,
      })
      .strict(),
    z
      .object({
        kind: z.literal("llm_key"),
        ...keyFields,
        name: keyFields.name.optional().openapi({
          description:
            'Left out, the API names the key by its kind: "Anthropic API key" for an API key, "Claude account" or "ChatGPT account" for a subscription\'s credential, or "Anthropic API key 2" and so on when that name is taken. A name you send must be free.',
        }),
        provider: z.enum(["anthropic", "openai"]),
      })
      .strict(),
    z
      .object({ kind: z.literal("app") })
      .passthrough()
      .openapi({
        description: "Not made here: answers 422. Connect an app in its flow.",
      }),
  ])
  .openapi("ServiceCreate");

export const updateServiceBodySchema = z
  .union([
    z.object({ name: z.string().trim().min(1).max(255) }).strict(),
    z.object({ vaultId: z.string().min(1) }).strict(),
    z.object({ allowPlainHttp: z.boolean() }).strict(),
    z.object({ enabled: z.boolean() }).strict(),
  ])
  .openapi("ServiceUpdate", {
    description:
      "Exactly one of name (rename), vaultId (move a key to another vault), allowPlainHttp (let the gateway send the service over plain http://) or enabled (turn the service on or off for agents).",
  });

export const putPermissionsBodySchema = z
  .object({
    service: z.enum(PERMISSION_LEVELS).nullable(),
    tools: z
      .array(
        z
          .object({ tool: z.string().min(1), level: z.enum(PERMISSION_LEVELS) })
          .strict(),
      )
      .max(500)
      .default([]),
  })
  .strict()
  .openapi("ServicePermissionsWrite");

const serviceAnswer = (description: string) => ({
  description,
  content: { "application/json": { schema: serviceSchema } },
});

export const createServiceRoute = v2Route({
  method: "post",
  path: "/vaults/{id}/services",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Add a key to a vault",
  description:
    "Adds an API key or an LLM key, allowed on the vault at once. An agent session uses it only when it lists it: one started later with it or with all the services, or one a person adds it to. A session that is running does not get it. The answer never carries the value.",
  request: {
    params: idParams("The vault's id."),
    body: {
      required: true,
      content: { "application/json": { schema: createServiceBodySchema } },
    },
  },
  responses: {
    201: serviceAnswer("The new service."),
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
    409: errorJson("The vault already holds a service with this name."),
    422: errorJson("Not valid, or an app (connect apps in their flow)."),
  },
});

/** A version as If-Match carries it, quoted or not, read as a number. */
const ifMatchVersion = z
  .string()
  .regex(/^"?\d{1,9}"?$/)
  .transform((raw) => Number(raw.replaceAll('"', "")))
  .optional();

const ifMatchHeaders = z.object({
  "if-match": ifMatchVersion.openapi({
    param: { name: "if-match", in: "header" },
    description:
      "The service's version as you read it. A newer one answers 409, and nothing changes.",
  }),
});

export const updateServiceRoute = v2Route({
  method: "patch",
  path: "/services/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Rename, move, turn off, or set plain http for a service",
  description:
    "Renames a service, moves a key to another vault you can use, turns it on or off for agents, or turns plain http on or off for it. A move resets the key's permissions to the default on the new vault.",
  request: {
    params: idParams("The service's id."),
    headers: ifMatchHeaders,
    body: {
      required: true,
      content: { "application/json": { schema: updateServiceBodySchema } },
    },
  },
  responses: {
    200: serviceAnswer("The service."),
    403: errorJson("You cannot use this service's vault, or the target vault."),
    404: errorJson("No such service, or no such vault, in this organization."),
    409: errorJson(
      "The name is taken, a policy rule names the key, or If-Match is stale.",
    ),
    422: errorJson("Not valid, or an app (apps cannot be moved)."),
  },
});

export const listVersionsRoute = v2Route({
  method: "get",
  path: "/services/{id}/versions",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List a key's versions",
  description:
    "The last 10 values a person set on a key, newest first. Never a value.",
  request: { params: idParams("The service's id.") },
  responses: {
    200: {
      description: "The versions.",
      content: {
        "application/json": {
          schema: z.object({ data: z.array(serviceVersionSchema) }),
        },
      },
    },
    404: errorJson("No such service in this organization."),
    422: errorJson("An app, which has no versions."),
  },
});

export const replaceValueBodySchema = z
  .object({
    // Fixed words: no issue message ever quotes the value back.
    value: z
      .string({ error: "Enter a value." })
      .min(1, { error: "Enter a value." })
      .max(10000, { error: "The value is too long." })
      .openapi({
        description:
          "The key's new value. Stored encrypted. No answer ever carries it back.",
      }),
  })
  .strict()
  .openapi("ReplaceServiceValue");

const requiredIfMatchHeaders = z.object({
  "if-match": ifMatchVersion.openapi({
    param: { name: "if-match", in: "header", required: true },
    description:
      "Required. The service's version as you read it. Missing answers 428; a newer one answers 409, and nothing changes.",
  }),
});

export const replaceValueRoute = v2Route({
  method: "put",
  path: "/services/{id}/value",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Replace a key's value",
  description:
    "Sets a new value on a key, as a new version. Agents use it on their next request. Never answers with the value. Audited as rotate.",
  request: {
    params: idParams("The service's id."),
    headers: requiredIfMatchHeaders,
    body: {
      required: true,
      content: { "application/json": { schema: replaceValueBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The service, at its new version. Never the value.",
      content: { "application/json": { schema: serviceDetailsSchema } },
    },
    403: errorJson("You cannot use this service's vault."),
    404: errorJson("No such key in this organization."),
    409: errorJson("If-Match is stale: the key changed since you read it."),
    422: errorJson(
      "Not valid, an app, a key read from 1Password, or a value a URL path cannot carry.",
    ),
    428: errorJson("No If-Match: send the version you read."),
  },
});

export const restoreVersionRoute = v2Route({
  method: "post",
  path: "/services/{id}/versions/{version}/restore",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Put an earlier version back",
  description:
    "Makes version n the key's value again, as a new version. A 1Password version brings back its reference. Audited as restore.",
  request: {
    params: z.object({
      id: z
        .string()
        .min(1)
        .max(64)
        .openapi({ param: { name: "id", in: "path" } }),
      version: z.coerce
        .number()
        .int()
        .min(1)
        .openapi({ param: { name: "version", in: "path" } }),
    }),
  },
  responses: {
    200: {
      description: "The service, now at a new version.",
      content: { "application/json": { schema: restoredSchema } },
    },
    404: errorJson("No such service or version in this organization."),
    422: errorJson("An app, which has no versions."),
  },
});

export const deleteServiceRoute = v2Route({
  method: "delete",
  path: "/services/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Delete a service",
  description:
    "Deletes a service: agents stop using it at once, and it leaves every list. It can be restored for 30 days, with the permissions it had, then it is destroyed. With destroy=true, a deleted service is destroyed now, with its versions and permissions: this cannot be undone. Audited as destroy.",
  request: {
    params: idParams("The service's id."),
    query: z.object({
      destroy: z.enum(["true", "false"]).optional().openapi({
        description:
          "true: destroy a service already deleted, for good. A live service answers 409.",
      }),
    }),
  },
  responses: {
    204: { description: "Deleted, or destroyed." },
    403: errorJson("You cannot use this service's vault."),
    404: errorJson("No such service in this organization."),
    409: errorJson("destroy=true on a service that is not deleted."),
  },
});

export const restoreServiceRoute = v2Route({
  method: "post",
  path: "/services/{id}/restore",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Restore a deleted service",
  description:
    "Brings back a service deleted in the last 30 days, with the permissions it had. Agents can use it again at once. Audited as restore.",
  request: { params: idParams("The service's id.") },
  responses: {
    200: {
      description: "The service, restored.",
      content: { "application/json": { schema: serviceSchema } },
    },
    403: errorJson("You cannot use this service's vault."),
    404: errorJson("No deleted service with this id in this organization."),
    409: errorJson("A live service in the vault has this service's name."),
  },
});

export const putPermissionsRoute = v2Route({
  method: "put",
  path: "/services/{id}/permissions",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Set what agents may do with a service",
  description:
    "Replaces the service's permissions on its vault: the service's own level, and a level for any tool that differs. service null with no tools clears them.",
  request: {
    params: idParams("The service's id."),
    body: {
      required: true,
      content: { "application/json": { schema: putPermissionsBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The service's permissions.",
      content: { "application/json": { schema: permissionsSchema } },
    },
    403: errorJson(
      "You cannot use this service's vault, or the plan does not include approvals.",
    ),
    404: errorJson("No such service in this organization."),
    409: errorJson(
      "Not expected: the service's vault is broken, it has no access record.",
    ),
    422: errorJson("Tools on a key, or a tool the app does not have."),
  },
});

/** Where a version's value is: kept here, or a 1Password or Keeper reference. */
const sourceOf = (
  valueSource: string,
): "inline" | "onepassword" | "keepersecurity" =>
  valueSource === "onepassword" || valueSource === "keepersecurity"
    ? valueSource
    : "inline";

/** A key is audited as a secret, an app as its connection. */
const auditResourceOf = (kind: ServiceView["kind"]) =>
  kind === "app" ? AUDIT_RESOURCES.APP_CONNECTION : AUDIT_RESOURCES.SECRET;

export const registerServiceRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(createServiceRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    if (body.kind === "app") {
      throw new ServiceError(
        "UNPROCESSABLE",
        "Apps are connected through the app flow, not made here.",
      );
    }
    const service = await withAudit(
      () => createKeyService(auth, id, body),
      (made) => ({
        organizationId: auth.organizationId,
        workspaceId: made.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId: made.id,
          vaultId: made.vaultId,
          name: made.name,
        },
      }),
    );
    return c.json(serviceToWire(service), 201);
  });

  app.openapi(updateServiceRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const ifMatch = c.req.valid("header")["if-match"];
    if (ifMatch !== undefined) {
      await assertServiceVersion(auth, id, ifMatch);
    }
    if ("vaultId" in body) {
      const moved = await withAudit(
        () => moveService(auth, id, body.vaultId, ifMatch),
        (m) => ({
          organizationId: auth.organizationId,
          workspaceId: m.service.vaultId,
          userId: auth.userId,
          userEmail: auth.userEmail,
          action: AUDIT_ACTIONS.MOVE,
          resource: AUDIT_RESOURCES.SECRET,
          source: AUDIT_SOURCE.API,
          metadata: {
            serviceId: m.service.id,
            name: m.service.name,
            fromVaultId: m.fromVaultId,
            vaultId: m.service.vaultId,
          },
        }),
      );
      // withAudit flushed the new vault. The old one still serves the key
      // from the gateway's cache until it is flushed too.
      if (moved.fromVaultId !== moved.service.vaultId) {
        await flushGatewayCache({ workspaceId: moved.fromVaultId });
      }
      return c.json(serviceToWire(moved.service), 200);
    }
    if ("enabled" in body) {
      const set = await withAudit(
        () => setServiceEnabled(auth, id, body.enabled, ifMatch),
        // Ids and the new setting only. withAudit flushes the vault from
        // the gateway, so the switch takes effect on the next request.
        (service) => ({
          organizationId: auth.organizationId,
          workspaceId: service.vaultId,
          userId: auth.userId,
          userEmail: auth.userEmail,
          action: AUDIT_ACTIONS.UPDATE,
          resource: auditResourceOf(service.kind),
          source: AUDIT_SOURCE.API,
          metadata: {
            serviceId: service.id,
            vaultId: service.vaultId,
            enabled: service.enabled,
          },
        }),
      );
      return c.json(serviceToWire(set), 200);
    }
    if ("allowPlainHttp" in body) {
      const set = await withAudit(
        () => setServicePlainHttp(auth, id, body.allowPlainHttp, ifMatch),
        // Ids and the new setting only.
        (service) => ({
          organizationId: auth.organizationId,
          workspaceId: service.vaultId,
          userId: auth.userId,
          userEmail: auth.userEmail,
          action: AUDIT_ACTIONS.UPDATE,
          resource: auditResourceOf(service.kind),
          source: AUDIT_SOURCE.API,
          metadata: {
            serviceId: service.id,
            vaultId: service.vaultId,
            allowPlainHttp: service.allowPlainHttp,
          },
        }),
      );
      return c.json(serviceToWire(set), 200);
    }
    const service = await withAudit(
      () => renameService(auth, id, body.name, ifMatch),
      (renamed) => ({
        organizationId: auth.organizationId,
        workspaceId: renamed.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: auditResourceOf(renamed.kind),
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId: renamed.id,
          vaultId: renamed.vaultId,
          name: renamed.name,
        },
      }),
    );
    return c.json(serviceToWire(service), 200);
  });

  app.openapi(deleteServiceRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    if (c.req.valid("query").destroy === "true") {
      // Audited inside the destroy's own transaction, and flushed after.
      await destroyService(auth, id);
      return c.body(null, 204);
    }
    await withAudit(
      () => deleteService(auth, id),
      (gone) => ({
        organizationId: auth.organizationId,
        workspaceId: gone.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: auditResourceOf(gone.kind),
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId: gone.id,
          vaultId: gone.vaultId,
          name: gone.name,
        },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(restoreServiceRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const service = await withAudit(
      () => restoreService(auth, id),
      (back) => ({
        organizationId: auth.organizationId,
        workspaceId: back.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.RESTORE,
        resource: auditResourceOf(back.kind),
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId: back.id,
          vaultId: back.vaultId,
          name: back.name,
        },
      }),
    );
    return c.json(serviceToWire(service), 200);
  });

  app.openapi(putPermissionsRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const put = await withAudit(
      () => putServicePermissions(auth, id, body),
      (p) => ({
        organizationId: auth.organizationId,
        workspaceId: p.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.POLICY,
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId: id,
          vaultId: p.vaultId,
          service: body.service,
          tools: body.tools.map((t) => `${t.tool}:${t.level}`),
        },
      }),
    );
    return c.json(permissionsToWire(put.permissions), 200);
  });

  app.openapi(listVersionsRoute, async (c) => {
    const { id } = c.req.valid("param");
    const rows = await listServiceVersions(c.get("auth"), id);
    return c.json(
      {
        data: rows.map((v) => ({
          version: v.version,
          createdAt: v.createdAt.toISOString(),
          createdByUserId: v.createdByUserId,
          current: v.current,
          hosts: [v.hostPattern],
          source: sourceOf(v.valueSource),
        })),
      },
      200,
    );
  });

  app.openapi(replaceValueRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const ifMatch = c.req.valid("header")["if-match"];
    // A credential is never overwritten blind.
    if (ifMatch === undefined) {
      return errorResponse(
        c,
        "precondition_required",
        "Send If-Match with the version you read.",
      );
    }
    const { value } = c.req.valid("json");
    await withAudit(
      () => replaceServiceValue(auth, id, value, ifMatch),
      // Ids and version numbers only, never the value. withAudit flushes
      // the vault at the gateway, so the next request uses the new value.
      (r) => ({
        organizationId: auth.organizationId,
        workspaceId: r.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.ROTATE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId: id,
          vaultId: r.vaultId,
          fromVersion: r.fromVersion,
          version: r.version,
        },
      }),
    );
    return c.json(detailsToWire(await getServiceDetails(auth, id)), 200);
  });

  app.openapi(restoreVersionRoute, async (c) => {
    const auth = c.get("auth");
    const { id, version } = c.req.valid("param");
    const done = await withAudit(
      () => restoreServiceVersion(auth, id, version),
      // Ids and version numbers only, never a value.
      (r) => ({
        organizationId: auth.organizationId,
        workspaceId: r.service.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.RESTORE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId: r.service.id,
          vaultId: r.service.vaultId,
          fromVersion: r.fromVersion,
          version: r.version,
        },
      }),
    );
    return c.json(
      {
        service: serviceToWire(done.service),
        fromVersion: done.fromVersion,
        version: done.version,
        restoredCreatedAt: done.restoredCreatedAt.toISOString(),
      },
      200,
    );
  });

  app.openapi(listServicesRoute, async (c) => {
    const auth = callerOf(c);
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const deleted = query.deleted === "true";
    const kind = query.kind ?? null;
    if (deleted && kind)
      throw new ServiceError(
        "BAD_REQUEST",
        "kind cannot be used with deleted=true.",
      );
    // A cursor names its list: a page of live services never continues the
    // deleted list, or the other way round, and a page of one kind never
    // continues another's.
    const scope = {
      list: deleted ? "vault_deleted_services" : "vault_services",
      organizationId: auth.organizationId,
      filters: { vault: id, ...(kind ? { kind } : {}) },
    };
    const after = query.cursor ? decodeCursor(query.cursor, scope) : null;
    const read = { after, take: query.limit + 1 };
    let rows;
    if (!deleted) {
      rows = await listVaultServices(auth, id, read, kind);
    } else if (isCallingIdentity(auth)) {
      throw new ServiceError(
        "FORBIDDEN",
        "Deleted services are for a person. An identity reads the live ones.",
      );
    } else {
      rows = await listDeletedVaultServices(auth, id, read);
    }
    // The deleted list pages by deletion time, carried as the position.
    const positioned = deleted
      ? rows.map((r) => ({ ...r, createdAt: r.deletedAt ?? r.createdAt }))
      : rows;
    const page = toPage(positioned, query, scope);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return c.json(
      {
        data: page.data.map((r) => serviceToWire(byId.get(r.id) ?? r)),
        nextCursor: page.nextCursor,
      },
      200,
    );
  });

  app.openapi(getServiceRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(
      detailsToWire(await getServiceDetails(c.get("auth"), id)),
      200,
    );
  });

  app.openapi(getPermissionsRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(
      permissionsToWire(await getServicePermissions(c.get("auth"), id)),
      200,
    );
  });
};
