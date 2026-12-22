import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  checkVaultSourceRef,
  getVaultSource,
  KEEPER_CONNECT_METHODS,
  listSourceEntries,
  listVaultSources,
  manageableSource,
  pairVaultSource,
  planSourceConnect,
  readPairedSource,
} from "../../services/external-source-service";
import type { VaultSourceView } from "../../services/external-source-service";
import { sourceCapabilities } from "../../services/source-providers";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  viaKeyOf,
  withAuditFirst,
} from "../../services/audit-service";
import { ServiceError } from "../../services/errors";
import {
  disconnectSource,
  gatewayChangedNothing,
  SOURCE_ENTRY_KINDS,
  SOURCE_PROBLEMS,
  type SourceEntry,
} from "../gateway-sources";
import { SOURCE_REF_MAX_BYTES } from "../../validations/source-ref";
import {
  decodeCursor,
  encodeCursor,
  pageArgs,
  pageQuerySchema,
  pageSchema,
  toPage,
} from "./cursor";
import { v2Route } from "./route";
import { callerOf } from "./caller";
import { errorJson, idParams } from "./errors";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/vaults/{id}/sources` and `/v2/sources/{id}`: the secret managers
 * connected to a vault. The gateway holds each connection (the sealed
 * token, the live link) and reads the provider: these routes ask it
 * through its door and never answer the connection's data or a value.
 * Connecting, disconnecting, browsing and checking need vault manage.
 */

export const sourceSchema = z
  .object({
    id: z.string(),
    provider: z.string().openapi({
      description: "The secret manager, for example onepassword.",
    }),
    name: z.string().nullable().openapi({
      description: "The name the secret manager gave, when it gave one.",
    }),
    status: z.string().openapi({
      description:
        'The connection\'s state, as the gateway wrote it. Usually "paired": disconnecting removes the row.',
    }),
    capabilities: z
      .object({
        browse: z.boolean().openapi({
          description: "true: its entries can be listed level by level.",
        }),
        search: z.boolean().openapi({
          description: "true: an item is found by a website.",
        }),
      })
      .openapi({ description: "How a person finds an item in it." }),
    usedBy: z.number().int().openapi({
      description:
        "How many keys of this vault read their value from this provider.",
    }),
    sessionsCanList: z.boolean().openapi({
      deprecated: true,
      description:
        "Deprecated, always false: secret managers are no longer added to sessions. A key points at an item instead.",
    }),
    lastConnectedAt: z.string().nullable().openapi({
      description: "ISO 8601. null: not recorded.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
  })
  .openapi("Source");

const toWire = (row: VaultSourceView): z.infer<typeof sourceSchema> => ({
  id: row.id,
  provider: row.provider,
  name: row.name,
  status: row.status,
  capabilities: sourceCapabilities(row.provider),
  usedBy: row.usedBy,
  sessionsCanList: false,
  lastConnectedAt: row.lastConnectedAt?.toISOString() ?? null,
  createdAt: row.createdAt.toISOString(),
});

const sourceLiveSchema = z
  .object({
    connected: z.boolean(),
    problem: z.enum(SOURCE_PROBLEMS).nullable().openapi({
      description:
        "Why it does not work now. unavailable: the secret manager or the gateway cannot be reached. listener_offline: the paired listener is not running. rejected: the secret manager refused the stored connection. null: no problem.",
    }),
  })
  .openapi("SourceLive");

export const sourceDetailsSchema = sourceSchema
  .extend({ live: sourceLiveSchema })
  .openapi("SourceDetails");

export const sourceEntrySchema = z
  .object({
    id: z.string().openapi({
      description: "Pass as ?parent= to list what is under it.",
    }),
    kind: z.enum(SOURCE_ENTRY_KINDS),
    name: z.string(),
    detail: z.string().nullable().openapi({
      description:
        "More about it: an item's category, a field's type, or the username and site Bitwarden found.",
    }),
    ref: z.string().nullable().openapi({
      description:
        "For a field: the reference a key points at. null for a folder or an item.",
    }),
  })
  .openapi("SourceEntry");

const trimmed = (min: number, max: number) =>
  z.string().trim().min(min).max(max);

export const connectSourceBodySchema = z
  .discriminatedUnion("provider", [
    z
      .object({
        provider: z.literal("onepassword"),
        serviceAccountToken: trimmed(1, 4096).openapi({
          description: "A 1Password service account token. Never shown again.",
        }),
      })
      .strict(),
    z
      .object({
        provider: z.literal("bitwarden"),
        pairingCode: z
          .string()
          .trim()
          .regex(/^[0-9a-fA-F]{64}_[0-9a-fA-F]{64}$/)
          .openapi({
            description:
              "The code `aac listen --psk` prints on the machine that runs the Bitwarden listener.",
          }),
      })
      .strict(),
    z
      .object({
        provider: z.literal("keepersecurity"),
        method: z.enum(KEEPER_CONNECT_METHODS).openapi({
          description:
            "How the Keeper Secrets Manager application is given: one_time_token (spent by this call), or its config as base64 or as JSON.",
        }),
        value: trimmed(1, 16384).openapi({
          description:
            "The one-time access token or the config, as `method` says. Never shown again.",
        }),
      })
      .strict(),
  ])
  .openapi("ConnectSourceBody");

const entriesQuerySchema = pageQuerySchema.extend({
  parent: z.string().min(1).max(512).optional().openapi({
    description:
      "The id of an entry from an earlier answer: list what is under it. Unset: the top. Browse providers only.",
  }),
  search: trimmed(1, 253).optional().openapi({
    description:
      "Browse providers: keep the names that contain it (any case). Search providers: required, the website to look for.",
  }),
});

const checkBodySchema = z
  .object({
    ref: z.string().min(1).max(SOURCE_REF_MAX_BYTES).openapi({
      description: "The reference to check, for example op://vault/item/field.",
    }),
  })
  .strict()
  .openapi("CheckSourceBody");

const sourceIdParams = idParams("The source's id.");

const NOT_MANAGED =
  "You can use this vault but not manage it, or your key may not manage.";
const UNAVAILABLE = errorJson(
  "The gateway or the secret manager could not be reached.",
);
// A source change is the gateway's to make and cannot be taken back, so
// its row is written first, fail closed: no change stands without it.
// When the gateway answers no, a failure row follows; when the outcome is
// unknown (a timeout), the first row stays, as the change may stand.
const SOURCE_AUDIT = {
  failClosed: true,
  changedNothing: gatewayChangedNothing,
} as const;
// A route's own 429 replaces the shared one of a key sent from a throttled
// address, so this one says both.
const LIMITED = errorJson(
  "The secret manager is limiting requests: try again in a minute. Also answered when an auth key (oc_auth_...) or a device key (oc_device_...) was sent from an address with too many failed tries; then Retry-After is the seconds to wait.",
);

export const listSourcesRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/sources",
  auth: "userOrIdentity",
  authOptions: VAULT_AUTH,
  summary: "List a vault's secret managers",
  description:
    "The secret managers connected to one vault, newest first. Never the connection's data.",
  request: { params: idParams("The vault's id."), query: pageQuerySchema },
  responses: {
    200: {
      description: "One page of secret managers.",
      content: { "application/json": { schema: pageSchema(sourceSchema) } },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const connectSourceRoute = v2Route({
  method: "post",
  path: "/vaults/{id}/sources",
  auth: "user",
  authOptions: VAULT_AUTH,
  idempotency: "refuse-not-stored",
  summary: "Connect a secret manager",
  description:
    "Connects a secret manager to a vault, or replaces the vault's connection of that provider. Anyone who manages the vault can then point its keys at anything the account can read.",
  request: {
    params: idParams("The vault's id."),
    body: {
      required: true,
      content: { "application/json": { schema: connectSourceBodySchema } },
    },
  },
  responses: {
    201: {
      description: "Connected.",
      content: { "application/json": { schema: sourceSchema } },
    },
    200: {
      description: "Replaced the vault's connection of that provider.",
      content: { "application/json": { schema: sourceSchema } },
    },
    403: errorJson(NOT_MANAGED),
    404: errorJson("No such vault in this organization."),
    422: errorJson(
      "Not valid, or details[0].issue is connection_rejected: the secret manager refused what you entered.",
    ),
    429: LIMITED,
    503: UNAVAILABLE,
  },
});

export const getSourceRoute = v2Route({
  method: "get",
  path: "/sources/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Get a secret manager",
  description:
    "One secret manager of a vault you can use, and whether it works now. Never the connection's data.",
  request: { params: sourceIdParams },
  responses: {
    200: {
      description: "The secret manager.",
      content: { "application/json": { schema: sourceDetailsSchema } },
    },
    403: errorJson("You cannot use its vault."),
    404: errorJson("No such source in this organization."),
  },
});

export const deleteSourceRoute = v2Route({
  method: "delete",
  path: "/sources/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Disconnect a secret manager",
  description:
    "Disconnects a secret manager from its vault. Keys that point at it stay, and send nothing until it is connected again.",
  request: { params: sourceIdParams },
  responses: {
    204: { description: "Disconnected." },
    403: errorJson(NOT_MANAGED),
    404: errorJson("No such source in this organization."),
    503: UNAVAILABLE,
  },
});

export const listSourceEntriesRoute = v2Route({
  method: "get",
  path: "/sources/{id}/entries",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List a secret manager's entries",
  description:
    "What a person picks a key's value from: folders, items and fields, by name. Never a value.",
  request: { params: sourceIdParams, query: entriesQuerySchema },
  responses: {
    200: {
      description: "One page of entries, in the secret manager's order.",
      content: {
        "application/json": { schema: pageSchema(sourceEntrySchema) },
      },
    },
    403: errorJson(NOT_MANAGED),
    404: errorJson("No such source in this organization, or no such parent."),
    409: errorJson("details[0].issue is not_connected."),
    422: errorJson(
      "Not valid, or details[0].issue is not_supported: this secret manager cannot do that (search providers need search and take no parent).",
    ),
    429: LIMITED,
    503: UNAVAILABLE,
  },
});

export const checkSourceRoute = v2Route({
  method: "post",
  path: "/sources/{id}/checks",
  auth: "user",
  authOptions: VAULT_AUTH,
  idempotency: "refuse-not-stored",
  summary: "Check a reference",
  description:
    "Whether a reference reads a value that can be sent. The value never leaves the gateway.",
  request: {
    params: sourceIdParams,
    body: {
      required: true,
      content: { "application/json": { schema: checkBodySchema } },
    },
  },
  responses: {
    200: {
      description: "Found.",
      content: {
        "application/json": {
          schema: z.object({ found: z.literal(true) }).openapi("SourceCheck"),
        },
      },
    },
    403: errorJson(NOT_MANAGED),
    404: errorJson("No such source in this organization."),
    409: errorJson("details[0].issue is not_connected."),
    422: errorJson(
      "details[0].issue is not_found, not_header_safe (the value cannot go in a header) or invalid_ref.",
    ),
    429: LIMITED,
    503: UNAVAILABLE,
  },
});

/** A page of entries the gateway answered whole. The cursor is the last id. */
const pageEntries = (
  entries: SourceEntry[],
  query: { limit: number; cursor?: string },
  scope: {
    list: string;
    organizationId: string;
    filters: Record<string, string | undefined>;
  },
): { data: SourceEntry[]; nextCursor: string | null } => {
  let start = 0;
  if (query.cursor) {
    const { id } = decodeCursor(query.cursor, scope);
    const at = entries.findIndex((entry) => entry.id === id);
    if (at < 0) {
      throw new ServiceError(
        "BAD_REQUEST",
        "The cursor is not valid for this list.",
      );
    }
    start = at + 1;
  }
  const data = entries.slice(start, start + query.limit);
  const last = data[data.length - 1];
  const more = start + query.limit < entries.length;
  return {
    data,
    nextCursor:
      more && last
        ? encodeCursor(scope, { createdAt: new Date(0), id: last.id })
        : null,
  };
};

export const registerSourceRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listSourcesRoute, async (c) => {
    const auth = callerOf(c);
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const scope = {
      list: "vault_sources",
      organizationId: auth.organizationId,
      filters: { vault: id },
    };
    const rows = await listVaultSources(auth, id, pageArgs(query, scope));
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(connectSourceRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    // Who may is settled first, so a refusal writes no row. Then the row
    // (see `SOURCE_AUDIT`), the pairing, and the source read back.
    const plan = await planSourceConnect(auth, id, body.provider);
    await withAuditFirst(
      {
        organizationId: auth.organizationId,
        workspaceId: id,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: plan.replacing ? AUDIT_ACTIONS.UPDATE : AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.SOURCE,
        source: AUDIT_SOURCE.API,
        // Ids and the provider: never the token or the pairing code. A new
        // source has no id until the gateway writes it: the vault and the
        // provider name it, one per vault.
        metadata: {
          ...(plan.replacing ? { sourceId: plan.replacing } : {}),
          vaultId: id,
          provider: body.provider,
          ...viaKeyOf(auth),
        },
      },
      () => pairVaultSource(plan.scope, body),
      SOURCE_AUDIT,
    );
    const source = await readPairedSource(plan.scope);
    return plan.replacing
      ? c.json(toWire(source), 200)
      : c.json(toWire(source), 201);
  });

  app.openapi(getSourceRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { source, live } = await getVaultSource(c.get("auth"), id);
    return c.json({ ...toWire(source), live }, 200);
  });

  app.openapi(deleteSourceRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    // Who may is settled first, so a refusal writes no row. Then the row
    // (see `SOURCE_AUDIT`) and the disconnect.
    const scope = await manageableSource(auth, id);
    await withAuditFirst(
      {
        organizationId: auth.organizationId,
        workspaceId: scope.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.SOURCE,
        source: AUDIT_SOURCE.API,
        metadata: {
          sourceId: id,
          vaultId: scope.vaultId,
          provider: scope.provider,
          ...viaKeyOf(auth),
        },
      },
      () => disconnectSource(scope),
      SOURCE_AUDIT,
    );
    return c.body(null, 204);
  });

  app.openapi(listSourceEntriesRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const entries = await listSourceEntries(auth, id, {
      parent: query.parent,
      search: query.search,
    });
    const page = pageEntries(entries, query, {
      list: "source_entries",
      organizationId: auth.organizationId,
      filters: { source: id, parent: query.parent, search: query.search },
    });
    return c.json(page, 200);
  });

  app.openapi(checkSourceRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { ref } = c.req.valid("json");
    await checkVaultSourceRef(c.get("auth"), id, ref);
    return c.json({ found: true as const }, 200);
  });
};
