import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  SERVICE_KINDS,
  SERVICE_STATES,
  askServicePermissions,
  assertServiceVersion,
  createKeyService,
  deleteService,
  destroyService,
  getServicePermissions,
  keepAskedPermissions,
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
import { FORM_CONNECT_METHODS } from "../connection-display";
import type { ServiceDetailsView } from "../../services/service-details-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAudit,
  withAuditTx,
} from "../../services/audit-service";
import {
  hostPatternSchema,
  injectionFormsSchema,
} from "../../validations/secret";
import {
  SOURCE_PROVIDER_IDS,
  isSourceProvider,
  sourceInputSchema,
  type SourceInput,
  type SourceProvider,
} from "../../validations/source-ref";
import type {
  KeyValueInput,
  ServiceView,
} from "../../services/service-service";
import {
  PERMISSION_LEVELS,
  TOOL_CLASSES,
  TOOL_FALLBACKS,
} from "../../services/permission-service";
import type {
  LevelCounts,
  ServicePermissions,
} from "../../services/permission-service";
import { ServiceError } from "../../services/errors";
import { RETENTION_DAYS } from "../../services/service-retention-service";
import { flushGatewayCache } from "../gateway-invalidate";
import { decodeCursor, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { v2Route } from "./route";
import { callerOf } from "./caller";
import { isCallingIdentity } from "../../services/vault-service";
import {
  APPROVAL_PLAN_NOTE,
  errorJson,
  errorResponse,
  idParams,
} from "./errors";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/vaults/{id}/services`, `/v2/services/{id}` and its permissions, and
 * their writes. Keys only: an app is connected through its sign-in flow,
 * so a create of kind app is 422.
 *
 * Never a value back: the create takes one (it is the key), and no answer
 * has a field for one. The service never loads one (`service-service.ts`).
 * A key read from a secret manager answers where (`source`), never what.
 * `v2-zero-credentials.test.ts` walks the OpenAPI file and fails on a
 * field named like a value.
 */

const levelSchema = z.enum(PERMISSION_LEVELS).nullable().openapi({
  description:
    "allow: always allowed. ask: a person approves each call first. never, on a service: the service's credential is not given to the agent session's calls, and they are sent without it. never, on a tool: the tool is refused. A service at never with a tool above never: that tool works and every other call to the service is refused. null: not set. The gateway gives agent sessions nothing from the service until a level is set, and tells the agent permission_not_set.",
});

const levelCounts = {
  allow: z.number().int().openapi({ description: "Tools always allowed." }),
  ask: z.number().int().openapi({ description: "Tools that need approval." }),
  never: z.number().int().openapi({ description: "Tools refused." }),
};
const levelCountsSchema = z
  .object(levelCounts)
  .openapi("PermissionLevelCounts", {
    description:
      "The app's tools that read, or those that write, counted by level. All zero for a key, which has no tools: its level is service.",
  });

const otherReadsWords =
  "The level of a GET or HEAD request that is none of the app's tools. On a key it is the same as service. On an app that takes one level it is too, from its next save: permissions stored before can still hold two. null: not set.";
const otherWritesWords =
  "The level of any other request that is none of the app's tools: create, update, delete. On a key, and on an app that takes one level, as for otherReads. null: not set.";

export const permissionSummarySchema = z
  .object({
    service: levelSchema,
    otherReads: levelSchema.openapi({ description: otherReadsWords }),
    otherWrites: levelSchema.openapi({ description: otherWritesWords }),
    exhaustive: z.boolean().openapi({
      description:
        "true: the app's tools are every request it can make (a database), so otherReads and otherWrites decide no request. false: a request outside the tools gets one of those two levels.",
    }),
    ...levelCounts,
    read: levelCountsSchema,
    write: levelCountsSchema,
    ungranted: z.array(z.enum(TOOL_CLASSES)).openapi({
      description:
        "What the connection was given no permission for at its app: read, write, or both. Agents cannot use it until the permission is given, whatever the levels say. Both: agents can use nothing of the service. This is what a request does, not its method: a read sent as a POST still works without write, and otherWrites decides it. Always empty for a plain key.",
    }),
    missingPermissions: z.boolean().openapi({
      description:
        "true: the app asks for a permission the connection does not hold. The service's permissions name them (notGranted). Always false for a plain key.",
    }),
  })
  .openapi("PermissionSummary");

export const keySourceSchema = z
  .object({
    provider: z.string().openapi({
      description: "The secret manager: onepassword or bitwarden.",
    }),
    ref: z.string().openapi({
      description:
        "The item's reference, for example op://Engineering/OpenAI/credential or bw://<secret id>. Never the value.",
    }),
    label: z.array(z.string()).nullable().openapi({
      description:
        'The names it was picked by, for display, for example ["Engineering", "OpenAI", "credential"]. null: none kept.',
    }),
  })
  .openapi("KeySource", {
    description:
      "Where a key reads its value: an item in a secret manager connected to its vault. The gateway reads the value when an agent's call needs it, and sends it to the key's own host only.",
  });

export const keyPermissionsSchema = z
  .object({
    page: z.string().nullable().openapi({
      description:
        "The page at the app where the key's permissions are set, for example its IAM user in the AWS console. null: the app gives no address for it.",
    }),
    linkText: z.string().nullable().openapi({
      description:
        'What a link to the page says, for example "About roles". null: the app has no words of its own, and permissions are added there.',
    }),
    change: z.string().nullable().openapi({
      description:
        'What to change at the app, for a key that is not given a permission itself, for example "Change the role of the key\'s user". null: the permission is added to the key, or to its user.',
    }),
  })
  .openapi("KeyPermissions");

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
    source: keySourceSchema.nullable().openapi({
      description:
        "Where the key reads its value. null: a value kept here, or an app.",
    }),
    keyPermissions: keyPermissionsSchema.nullable().openapi({
      description:
        "For an app given a key, when the app can be asked what the key may do: where that is set at the app. Once changed there, POST /services/{id}/permissions/refresh reads it again. null: a plain key, an app that is signed in to, or one that cannot be asked. Always null for an identity, which changes nothing at the app: the page can name the key's user.",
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
    keyId: z.string().nullable().openapi({
      description:
        "Which key an app holds, masked, for example AKIA...MPLE. Never the key. null: a key, or an app that records none.",
    }),
    keyAccount: z.string().nullable().openapi({
      description:
        "The provider account an app's key belongs to, for AWS the account id. null: a key, or an app that records none.",
    }),
    keyUser: z.string().nullable().openapi({
      description:
        "The provider user an app's key belongs to, for AWS the IAM user's name. null: a key, or an app that records none.",
    }),
    connectedWith: z.enum(FORM_CONNECT_METHODS).nullable().openapi({
      description:
        "The form an app was connected in: a pasted key (api_key) or account details (credentials_import). null: a key, an app that signed in, or one connected before this was recorded.",
    }),
    accessLimit: z
      .object({ calendars: z.array(z.string()) })
      .nullable()
      .openapi({
        description:
          "Which part of an app's account agents reach, whatever the permissions say: the ids of the calendars of a Google Calendar service. An empty list: none. null: no limit.",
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
    source: z.enum(["inline", ...SOURCE_PROVIDER_IDS]).openapi({
      description:
        "inline: a value kept here. Otherwise the secret manager whose item it read, when used.",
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
    granted: z.boolean().openapi({
      description:
        "false: the tool needs a permission the connection does not hold, so the app refuses it whatever its level. For an app signed in to, one the person did not give. For an app given a key, one the key lacks at the app, where the app could be asked. See notGranted. Always true where nothing is known of what the connection holds. Also true for a tool the connection cannot use that is the same request as one it can (monday.com's queries are one address): its level still decides that request, so it is not left out.",
    }),
    fallsTo: z.enum(TOOL_FALLBACKS).openapi({
      description:
        "The level that decides the tool when it has none of its own: otherReads, otherWrites, or service (the stricter of the two) for one that can be either. By how the tool is sent, so a tool that reads can fall to otherWrites.",
    }),
  })
  .openapi("ToolPermission");

export const notGrantedPermissionSchema = z
  .object({
    scope: z.string().openapi({
      description: "The app's own id for the permission.",
    }),
    name: z.string(),
    description: z.string(),
    tools: z.array(z.string()).openapi({
      description:
        "The tools the connection cannot use now and needs this permission for: their ids, as in tools. A tool that works with either of two missing permissions is under both, and so is one that needs both. Empty when no tool waits on it, and for an app whose tools are not matched to single permissions: the tools it cannot use are then those with granted false.",
    }),
  })
  .openapi("NotGrantedPermission");

export const permissionsSchema = z
  .object({
    service: levelSchema.openapi({
      description:
        "The service's own level. For an app whose otherReads and otherWrites differ, the stricter of the two.",
    }),
    otherReads: levelSchema.openapi({ description: otherReadsWords }),
    otherWrites: levelSchema.openapi({ description: otherWritesWords }),
    otherSplit: z.boolean().openapi({
      description:
        "Whether a save can set otherReads and otherWrites apart on this service. false: a key, an app with no tools, and an app where the method does not say what a request does (AWS, Salesforce, Vertex AI, a database).",
    }),
    tools: z.array(toolPermissionSchema).openapi({
      description: "One row per tool of the app. Empty for a key.",
    }),
    notGranted: z.array(notGrantedPermissionSchema).openapi({
      description:
        "The app's permissions that the connection does not hold. For an app signed in to, signing in again and giving them clears it, unless grantSetAtApp is true. For an app given a key, they are added at the app (keyPermissions says where), and POST /services/{id}/permissions/refresh then clears it. Empty for a plain key, and for an app that holds them all.",
    }),
    grantSetAtApp: z.boolean().openapi({
      description:
        "true: signing in to this app asks for no permissions. What a connection holds is set on the app at its provider, so what is in notGranted is added there first, and signing in again then reads it. notGranted then names only permissions a tool waits on.",
    }),
  })
  .openapi("ServicePermissions");

const levelCountsToWire = ({ allow, ask, never }: LevelCounts) => ({
  allow,
  ask,
  never,
});

/** A service's permission summary as the API sends it: the fields named one
 *  by one, so nothing else on the view can reach an answer. */
export const permissionSummaryToWire = (
  summary: ServiceView["permissionSummary"],
): z.infer<typeof permissionSummarySchema> => ({
  service: summary.service,
  otherReads: summary.otherReads,
  otherWrites: summary.otherWrites,
  exhaustive: summary.exhaustive,
  ...levelCountsToWire(summary),
  read: levelCountsToWire(summary.read),
  write: levelCountsToWire(summary.write),
  ungranted: summary.ungranted,
  missingPermissions: summary.missingPermissions,
});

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
  permissionSummary: permissionSummaryToWire(service.permissionSummary),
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
  source: service.source && {
    provider: service.source.provider,
    ref: service.source.ref,
    label: service.source.label,
  },
  keyPermissions: service.keyPermissions && {
    page: service.keyPermissions.page,
    linkText: service.keyPermissions.linkText,
    change: service.keyPermissions.change,
  },
});

const detailsToWire = (
  service: ServiceDetailsView,
): z.infer<typeof serviceDetailsSchema> => ({
  ...serviceToWire(service),
  sentAs: service.sentAs,
  addedBy: service.addedBy ? { name: service.addedBy.name } : null,
  keyId: service.keyId,
  keyAccount: service.keyAccount,
  keyUser: service.keyUser,
  connectedWith: service.connectedWith,
  accessLimit: service.accessLimit && {
    calendars: service.accessLimit.calendars,
  },
});

export const permissionsToWire = (
  permissions: ServicePermissions,
): z.infer<typeof permissionsSchema> => ({
  service: permissions.service,
  otherReads: permissions.otherReads,
  otherWrites: permissions.otherWrites,
  otherSplit: permissions.otherSplit,
  tools: permissions.tools.map((t) => ({
    tool: t.tool,
    name: t.name,
    description: t.description,
    class: t.class,
    level: t.level,
    granted: t.granted,
    fallsTo: t.fallsTo,
  })),
  notGranted: permissions.notGranted.map((p) => ({
    scope: p.scope,
    name: p.name,
    description: p.description,
    tools: [...p.tools],
  })),
  grantSetAtApp: permissions.grantSetAtApp,
});

export const listServicesRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/services",
  auth: "userOrIdentity",
  authOptions: VAULT_AUTH,
  summary: "List a vault's services",
  description:
    "The apps and keys in one vault, newest first. Never a value, and nothing derived from one. With kind, services of that kind alone. With source, the keys that read their value from that secret manager. With deleted=true, the vault's deleted services instead (Recently deleted), the last deleted first. An identity reads the services of a vault it reaches, to choose them for a session, and not the deleted ones (403).",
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
      source: z.enum(SOURCE_PROVIDER_IDS).optional().openapi({
        description:
          "Only keys that read their value from this secret manager. Not taken together with deleted=true.",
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

const keyName = z.string().trim().min(1).max(255);

const keyValue = z.string().min(1).max(10000).openapi({
  description:
    "The key itself. Stored encrypted. No answer ever carries it back.",
});

/**
 * `.meta()`, not `.openapi()`: the schema comes from
 * `validations/source-ref`, which builds on plain `zod` (see
 * `injectionField`).
 */
const keySource = sourceInputSchema.meta({
  description: [
    "Where the gateway reads the value instead of one kept here: an item in a secret manager connected to this vault. Needs vault manage.",
    "",
    "- `provider`: `onepassword` or `bitwarden`.",
    "- `ref`: for onepassword `op://vault/item/field` or `op://vault/item/section/field`; for bitwarden `bw://<secret id>`, the id of a Secrets Manager secret. `GET /v2/sources/{id}/entries` lists them.",
    "- `label`: up to 4 names to show for it, for example the vault, item and field. Each is kept trimmed and cut to 200 characters (ending in …), and an empty one is left out.",
  ].join("\n"),
  example: {
    provider: "onepassword",
    ref: "op://Engineering/OpenAI/credential",
    label: ["Engineering", "OpenAI", "credential"],
  },
});

/**
 * A key's value: pasted, or read from a source, exactly one. Both refusals
 * are issue `value_or_source`. Fixed words: no issue ever quotes the value
 * back.
 */
const valueOrSource = (
  body: { value?: string; source?: unknown },
  ctx: z.RefinementCtx,
): void => {
  if (body.value === undefined && body.source === undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["value"],
      params: { issue: "value_or_source" },
      message: "Enter a value.",
    });
  } else if (body.value !== undefined && body.source !== undefined) {
    ctx.addIssue({
      code: "custom",
      path: ["source"],
      params: { issue: "value_or_source" },
      message: "Send a value or a source, not both.",
    });
  }
};

/** The body's value or source, of which the schema let exactly one through. */
const keyValueOf = ({
  value,
  source,
}: {
  value?: string;
  source?: SourceInput;
}): KeyValueInput => (source ? { source } : { value: value ?? "" });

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

const apiKeyFields = {
  kind: z.literal("api_key"),
  name: keyName,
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
};

const llmKeyFields = {
  kind: z.literal("llm_key"),
  name: keyName.optional().openapi({
    description:
      'Left out, the API names the key by its kind and what its provider says of it: "Claude account (ada@example.com)" for a Claude subscription, "ChatGPT account (ada@example.com)" for a ChatGPT one, "Anthropic API key (Acme)" for an Anthropic API key (its organization), and "OpenAI API key" for an OpenAI one. When the provider says nothing, the kind alone ("Claude account"). When that name is taken, "Claude account (ada@example.com) 2" and so on. A name you send must be free.',
  }),
  provider: z.enum(["anthropic", "openai"]),
};

const appNotMadeHere = z
  .object({ kind: z.literal("app") })
  .passthrough()
  .openapi({
    description: "Not made here: answers 422. Connect an app in its flow.",
  });

/** A vault's key: its value, or an item of a source connected to the vault. */
const valueOrSourceFields = {
  value: keyValue.optional().openapi({
    description:
      "The key itself. Stored encrypted. No answer ever carries it back. Send this or source.",
  }),
  source: keySource.optional(),
};

export const createServiceBodySchema = z
  .discriminatedUnion("kind", [
    z
      .object({ ...apiKeyFields, ...valueOrSourceFields })
      .strict()
      .superRefine(valueOrSource),
    z
      .object({ ...llmKeyFields, ...valueOrSourceFields })
      .strict()
      .superRefine(valueOrSource),
    appNotMadeHere,
  ])
  .openapi("ServiceCreate");

/**
 * A shared key holds its value: a source is connected to one vault, and a
 * shared key is in none.
 */
export const createSharedKeyBodySchema = z
  .discriminatedUnion("kind", [
    z.object({ ...apiKeyFields, value: keyValue }).strict(),
    z.object({ ...llmKeyFields, value: keyValue }).strict(),
    appNotMadeHere,
  ])
  .openapi("SharedServiceCreate");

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
    service: z.enum(PERMISSION_LEVELS).nullable().openapi({
      description:
        "The service's own level, and the level of every tool the body does not name. null with no tools clears the permissions.",
    }),
    otherReads: z.enum(PERMISSION_LEVELS).optional().openapi({
      description:
        "An app's level for a GET or HEAD request that is none of its tools. Left out: the same as service. 422 on a key, with service null, and when it differs from otherWrites on a service whose otherSplit is false.",
    }),
    otherWrites: z.enum(PERMISSION_LEVELS).optional().openapi({
      description:
        "An app's level for any other request that is none of its tools. Left out: the same as service. 422 as for otherReads.",
    }),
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
  .openapi("ServicePermissionsWrite", {
    description: `The levels to store. ask, on the service or a tool, is an approval. ${APPROVAL_PLAN_NOTE}`,
  });

/** The levels of a permissions write, for its audit row. Levels and tool ids only. */
export const permissionAuditLevels = (
  body: z.infer<typeof putPermissionsBodySchema>,
) => ({
  service: body.service,
  ...(body.otherReads === undefined ? {} : { otherReads: body.otherReads }),
  ...(body.otherWrites === undefined ? {} : { otherWrites: body.otherWrites }),
  tools: body.tools.map((t) => `${t.tool}:${t.level}`),
});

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
    "Adds an API key or an LLM key, allowed on the vault at once. Its value is sent here, or read by the gateway from an item in a secret manager connected to the vault (source, for who manages the vault). An agent session uses it only when it lists it: one started later with it or with all the services, or one a person adds it to. A session that is running does not get it. The answer never carries the value.",
  request: {
    params: idParams("The vault's id."),
    body: {
      required: true,
      content: { "application/json": { schema: createServiceBodySchema } },
    },
  },
  responses: {
    201: serviceAnswer("The new service."),
    403: errorJson(
      "You cannot use this vault, or a source needs you to manage it.",
    ),
    404: errorJson("No such vault in this organization."),
    409: errorJson(
      "The vault already holds a service with this name, or the secret manager is not connected to it (issue source_not_connected).",
    ),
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
    "Renames a service, moves a key to another vault you can use, turns it on or off for agents, or turns plain http on or off for it. A move resets the key's permissions to the default on the new vault. A key read from a secret manager stays in its vault: its source is connected there.",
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
    422: errorJson(
      "Not valid, an app (apps cannot be moved), or a key read from a secret manager (issue source_key_not_movable).",
    ),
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
      .optional()
      .openapi({
        description:
          "The key's new value. Stored encrypted. No answer ever carries it back. Send this or source.",
      }),
    source: keySource.optional(),
  })
  .strict()
  .superRefine(valueOrSource)
  .openapi("ReplaceServiceValue", {
    description:
      "Exactly one of value (a value kept here) and source (an item the gateway reads from a secret manager connected to the vault).",
  });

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
    "Sets a new value on a key, as a new version: a value sent here, or an item in a secret manager connected to the vault (source, for who manages the vault). Agents use it on their next request. Never answers with the value. Audited as rotate.",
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
    403: errorJson(
      "You cannot use this service's vault, or a source needs you to manage it.",
    ),
    404: errorJson("No such key in this organization."),
    409: errorJson(
      "If-Match is stale (the key changed since you read it), or the secret manager is not connected to the vault (issue source_not_connected).",
    ),
    422: errorJson("Not valid, an app, or a value a URL path cannot carry."),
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
    "Makes version n the key's value again, as a new version. A version read from a secret manager brings back its reference: for who manages the vault, while that source is connected to it. Audited as restore.",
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
    403: errorJson(
      "You cannot use this service's vault, or the version reads from a source and you do not manage the vault.",
    ),
    404: errorJson("No such service or version in this organization."),
    409: errorJson(
      "The version's secret manager is not connected to the vault (issue source_not_connected).",
    ),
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
    "Replaces the service's permissions on its vault: the service's own level, a level for any tool that differs, and for an app the levels of a request that is none of its tools (otherReads, otherWrites). service null with no tools clears them.",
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

export const refreshPermissionsRoute = v2Route({
  method: "post",
  path: "/services/{id}/permissions/refresh",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read again what a service's key may do",
  description:
    "For an app given a key whose permissions are set at the app itself and read from it (AWS, Cloudflare, Twilio and others): asks the app again what the stored key may do, keeps the answer, and answers the service's permissions as they read now. An app can answer that it will not say for this key: nothing is then known of it, and every tool is granted. Use it after changing the key's permissions at the app. One question per service at a time: a second one made while the app is being asked answers 429. No level is changed, and nothing of the key is in the answer. Audited as update.",
  request: { params: idParams("The service's id.") },
  responses: {
    200: {
      description: "The service's permissions, as they read now.",
      content: { "application/json": { schema: permissionsSchema } },
    },
    403: errorJson("You cannot use this service's vault."),
    404: errorJson("No such service in this organization."),
    422: errorJson("This service's permissions are not read from its app."),
    429: errorJson("The app is already being asked about this service."),
    503: errorJson(
      "The app gave no answer: it could not be reached, or it refused the key's question. Nothing was changed.",
    ),
  },
});

/** Where a version's value is: kept here, or a source's item. */
const sourceOf = (valueSource: string): "inline" | SourceProvider =>
  isSourceProvider(valueSource) ? valueSource : "inline";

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
    const { value, source, ...key } = body;
    const valueSource = source?.provider ?? "inline";
    // The key and its audit row commit together: no row, no key.
    const service = await createKeyService(
      auth,
      id,
      { ...key, ...keyValueOf({ value, source }) },
      undefined,
      (made) => ({
        organizationId: auth.organizationId,
        workspaceId: id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.SECRET,
        source: AUDIT_SOURCE.API,
        metadata: {
          serviceId: made.id,
          vaultId: id,
          name: made.name,
          valueSource,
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
          ...permissionAuditLevels(body),
        },
      }),
    );
    return c.json(permissionsToWire(put.permissions), 200);
  });

  app.openapi(refreshPermissionsRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    // The app is asked first, outside any transaction: it can take
    // seconds. Its answer and the record of it are then kept together or
    // not at all.
    const asked = await askServicePermissions(auth, id);
    await withAuditTx(
      (tx) => keepAskedPermissions(tx, asked),
      // Nothing kept (the key was replaced meanwhile): nothing to record.
      (kept) =>
        kept
          ? {
              organizationId: auth.organizationId,
              workspaceId: asked.vaultId,
              userId: auth.userId,
              userEmail: auth.userEmail,
              action: AUDIT_ACTIONS.UPDATE,
              resource: AUDIT_RESOURCES.APP_CONNECTION,
              source: AUDIT_SOURCE.API,
              // What was asked, never what the key may do or anything of it.
              metadata: {
                serviceId: id,
                vaultId: asked.vaultId,
                refreshed: "grant",
              },
            }
          : null,
    );
    return c.json(
      permissionsToWire(await getServicePermissions(auth, id)),
      200,
    );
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
    const given = keyValueOf(c.req.valid("json"));
    await replaceServiceValue(
      auth,
      id,
      given,
      ifMatch,
      // Ids, version numbers and where the value is read, never the value.
      // Written with the new version, and the vault is flushed at the
      // gateway after the commit, so the next request uses the new value.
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
          valueSource: given.source?.provider ?? "inline",
        },
      }),
    );
    return c.json(detailsToWire(await getServiceDetails(auth, id)), 200);
  });

  app.openapi(restoreVersionRoute, async (c) => {
    const auth = c.get("auth");
    const { id, version } = c.req.valid("param");
    const done = await restoreServiceVersion(
      auth,
      id,
      version,
      // Ids and version numbers only, never a value. Written with the
      // restored version, in its transaction.
      (r) => ({
        organizationId: auth.organizationId,
        workspaceId: r.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.RESTORE,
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
    const source = query.source ?? null;
    if (deleted && (kind || source))
      throw new ServiceError(
        "BAD_REQUEST",
        "kind and source cannot be used with deleted=true.",
      );
    // A cursor names its list: a page of live services never continues the
    // deleted list, or the other way round, and a page of one filter never
    // continues another's.
    const scope = {
      list: deleted ? "vault_deleted_services" : "vault_services",
      organizationId: auth.organizationId,
      filters: {
        vault: id,
        ...(kind ? { kind } : {}),
        ...(source ? { source } : {}),
      },
    };
    const after = query.cursor ? decodeCursor(query.cursor, scope) : null;
    const read = { after, take: query.limit + 1 };
    let rows;
    if (!deleted) {
      rows = await listVaultServices(auth, id, read, { kind, source });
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
    const forIdentity = isCallingIdentity(auth);
    return c.json(
      {
        data: page.data.map((r) => {
          const service = serviceToWire(byId.get(r.id) ?? r);
          // The page can name the key's user, which only a person reads.
          return forIdentity ? { ...service, keyPermissions: null } : service;
        }),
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
