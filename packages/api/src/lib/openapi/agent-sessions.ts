import { z } from "@hono/zod-openapi";
import { VAULT_COLORS } from "../vault-colors";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  addAgentSessionService,
  changeAgentSession,
  endAgentSession,
  getAgentSession,
  listAgentSessions,
  removeAgentSessionService,
  startAgentSession,
} from "../../services/agent-session-service";
import {
  SESSION_VIAS,
  SHOWN_SESSION_STATUSES,
} from "../../services/agent-session-service";
import { IDENTITY_KINDS } from "../../services/identity-service";
import type {
  AgentSessionView,
  SessionEnd,
} from "../../services/agent-session-service";
import { agentGateway } from "../agent-gateway";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, errorResponse, idParams } from "./errors";
import { mcpAppLabelSchema } from "./mcp-app-schema";
import { v2Route } from "./route";
import { callerOf } from "./caller";

/**
 * `/v2/agent-sessions`: the agent sessions on the vaults the caller can
 * use. A session is a token (`oc_agent_...`) for chosen services of one
 * vault, with an end. The token is in the answer that starts the session
 * and in no other: no read returns it.
 *
 * An identity's key (a machine's auth key or a device key) is taken on
 * these seven routes too. It starts sessions on the vaults it reaches and
 * sees only the ones it started.
 */

/** No vault is named in a header. */
const SESSION_AUTH = { requireWorkspace: false } as const;

/** The shortest and the longest a session may run, in seconds. */
export const MIN_SESSION_SECONDS = 5 * 60;
export const MAX_SESSION_SECONDS = 90 * 24 * 60 * 60;

export const MAX_SESSION_NAME_LENGTH = 64;

/**
 * A label: a short lowercase name for which agent this is or where it
 * runs. It never decides access.
 */
export const sessionLabelSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9._-]{0,31}$/,
    "Use 1 to 32 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.",
  );

/**
 * A session's name: 1 to 64 characters, and nothing a reader cannot see.
 * A name is shown to a person who decides on it (an agent's own name on
 * the page that approves its request), so it carries no control character,
 * no line break, no direction override and no zero-width character: each
 * is a way to make a name read as something it is not.
 */
export const sessionNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_SESSION_NAME_LENGTH)
  // The control characters (Unicode Cc) and the invisible ones (the soft
  // hyphen, the direction marks and overrides, the zero-width characters,
  // the line and paragraph separators) spelled out, with no regex flag: an
  // OpenAPI pattern cannot carry one (see `pattern-flags.ts`).
  .regex(
    // eslint-disable-next-line no-control-regex -- refusing them is the point
    /^[^\x00-\x1F\x7F-\x9F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u2069\uFEFF\uFFF9-\uFFFB]+$/,
    "Use no control or invisible characters.",
  );

const resourceId = (description: string) =>
  z.string().min(1).max(64).openapi({ description });

/**
 * Where a session sends its calls: the one shape every answer that hands
 * out a token uses. The scheme is https where the gateway ends TLS for
 * agents (hosted), else http.
 */
export const sessionGatewaySchema = z
  .object({
    address: z.string().openapi({
      description: "The gateway's host and port, with no scheme.",
      example: "gateway.onecli.sh:443",
    }),
    scheme: z.enum(["http", "https"]).openapi({
      description:
        "The scheme of the proxy URL the agent uses: https where the gateway ends TLS for agents, else http. Use it as given.",
      example: "https",
    }),
  })
  .openapi("AgentSessionGateway", {
    description:
      "Where the agent reaches the gateway. Build the proxy URL from this and decide nothing yourself.",
  });

export const SESSION_STATUSES = SHOWN_SESSION_STATUSES;

/** Who started a session. A label: nothing is allowed or refused by it. */
/** The caller's own key that started a session. Never another person's. */
export const sessionStartingKeySchema = z
  .object({
    id: z.string(),
    live: z.boolean().openapi({
      description:
        "true: the key still works, not revoked and not expired. Revoking it (DELETE /v2/keys/{id}) ends the sessions it started.",
    }),
  })
  .openapi("AgentSessionStartingKey");

/** The identity that started a session. Its name stays after a delete. */
export const sessionStartingIdentitySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(IDENTITY_KINDS).openapi({
      description:
        "machine: a machine identity of the vault. device: a person's device, signed in by onecli login.",
    }),
    paused: z.boolean().openapi({
      description:
        "true: the identity is paused, so this session is paused until it is turned on.",
    }),
    deleted: z.boolean().openapi({
      description:
        "true: the identity was deleted (a machine) or signed out (a device), and this session ended.",
    }),
  })
  .openapi("AgentSessionStartingIdentity");

export const sessionStartedBySchema = z
  .object({
    via: z.enum(SESSION_VIAS).openapi({
      description:
        "dashboard: a person in the dashboard. key: an API key. request: a person approved the agent's own request. identity: a machine identity's auth key, or a device key (onecli run on a signed-in device). mcp: a person connected a chat app over MCP.",
    }),
    person: z.string().nullable().openapi({
      description:
        "The member's name, else their email: who started it, or who approved its request. For a device: its person. null: a machine identity started it, or that account is gone and the session works no more.",
    }),
    keyName: z.string().nullable().openapi({
      description: "The API key's name, for key. null otherwise.",
    }),
    yourKey: sessionStartingKeySchema.nullable().openapi({
      description:
        "For key, when that key is your own. null otherwise, so another person's key id is never told.",
    }),
    identity: sessionStartingIdentitySchema.nullable().openapi({
      description:
        "For identity: the identity that started it. null otherwise.",
    }),
    // A union, not `.nullable()`: that would mark the shared `McpApp`
    // itself as nullable, for every answer that names one.
    mcpApp: z.union([mcpAppLabelSchema, z.null()]).openapi({
      description:
        "For mcp: the chat app the person connected. null otherwise.",
    }),
  })
  .openapi("AgentSessionStartedBy");

/** One thing a session may use: a service of its vault. */
export const sessionServiceSchema = z
  .object({
    id: z.string(),
    kind: z.enum(["app", "api_key", "llm_key"]).openapi({
      description: "app, api_key and llm_key: a service of the vault.",
    }),
    name: z.string(),
    app: z.string().nullable().openapi({
      description:
        "The app or LLM provider, for example github or anthropic. null for a plain API key.",
    }),
    shared: z.boolean().openapi({
      description:
        "true: a service of the organization that is shared with this vault. It is not the vault's own, so it is not in GET /v2/vaults/{id}/services and has no page under the vault. false: the vault's own service.",
    }),
  })
  .openapi("AgentSessionService");

const summaryShape = {
  id: z.string(),
  name: z.string().openapi({
    description:
      "A label for a person to read. Another session may have the same name: a session is found by its id.",
  }),
  vaultId: z.string(),
  vault: z
    .object({
      id: z.string(),
      name: z.string(),
      logoUrl: z.string().nullable().openapi({
        description:
          "The URL of the vault's image, as the vault's own answer gives it. null: it has none.",
      }),
      color: z.enum(VAULT_COLORS).openapi({
        description:
          "The colour of the vault's default tile, as the vault's own answer gives it.",
        example: "navy",
      }),
    })
    .openapi({
      description:
        "The session's vault: its vaultId, with the name the vault list shows.",
    }),
  kind: sessionLabelSchema.nullable().openapi({
    description:
      "Which agent this is, as it said itself: a short lowercase label such as claude, codex or cursor. It never decides access. null: not known.",
    example: "claude",
  }),
  provider: sessionLabelSchema.nullable().openapi({
    description:
      "Where the agent runs: a short lowercase label. It never decides access. null: not known.",
    example: "boat",
  }),
  runtime: sessionLabelSchema.nullable().openapi({
    description:
      "What the agent runs on, for example docker or macos. A label. null: not known.",
    example: "docker",
  }),
  status: z.enum(SESSION_STATUSES).openapi({
    description:
      'live: its token works. paused: it is not over, but its token does not work now, because what started it cannot use this vault now: the person can no longer use it, or the identity is paused (startedBy.identity.paused). It works again by itself when that changes, and until then it can still be renamed, changed and ended. In words for a person: "Paused: <name> can no longer use this vault. It works again when they can." expired: its end date has passed. ended: someone ended it, its key was revoked, or its identity was deleted. An expired or ended session stays listed for 30 days.',
  }),
  startedBy: sessionStartedBySchema,
  services: z.array(sessionServiceSchema).openapi({
    description: "What the session may use, by name. Never a value.",
  }),
  serviceCount: z.number().int().openapi({
    description:
      "How many services the session may use: the length of services.",
  }),
  requestCount: z.number().int().openapi({
    description:
      "How many requests the session has sent through the gateway since it started, whatever was decided: allowed, blocked, held for approval or rate limited. Counted up to 1000: see requestCountCapped.",
  }),
  requestCountCapped: z.boolean().openapi({
    description:
      "true: the session sent more than requestCount (1000), and a person reads it as 1,000+.",
  }),
  createdAt: z.string().openapi({ description: "ISO 8601." }),
  expiresAt: z.string().nullable().openapi({
    description:
      "ISO 8601. When the session stops by itself. null: it runs until someone ends it.",
  }),
  endedAt: z.string().nullable().openapi({
    description: "ISO 8601. When it was ended. null: it was not.",
  }),
  lastUsedAt: z.string().nullable().openapi({
    description:
      "ISO 8601. When the gateway last checked its token, to the minute. null: never used.",
  }),
};

/** A session as the list shows it: the same as one read of it. */
export const agentSessionSummarySchema = z
  .object(summaryShape)
  .openapi("AgentSessionSummary");

export const agentSessionSchema = z
  .object(summaryShape)
  .openapi("AgentSession");

// Its own object, not an extension by reference: the OpenAPI file then
// names this schema as the place of `token`, and the check on where a
// secret may appear can allow it by that exact place.
export const startedAgentSessionSchema = z
  .object({
    ...agentSessionSchema.shape,
    token: z.string().openapi({
      description:
        "The session's token (oc_agent_...). Shown here once. Store it now: it cannot be read again.",
      example: "oc_agent_exampleexampl_example",
    }),
    gateway: sessionGatewaySchema,
  })
  .openapi("StartedAgentSession");

/**
 * What a session is given and how long it runs: the fields a start, and
 * the approval of an agent's request, share.
 */
export const sessionServicesShape = {
  services: z
    .union([z.literal("all"), z.array(resourceId("A service's id.")).max(500)])
    .openapi({
      description:
        'The services the session may use: their ids, or "all" for every service the vault has now, its own and the ones shared with it. A service added to the vault later is not in the session. An id that is not a live service of the vault: 404, and nothing is started.',
    }),
  sourceIds: z.array(resourceId("A source's id.")).max(50).optional().openapi({
    deprecated: true,
    description:
      "Deprecated: secret managers are no longer added to sessions. Point a key at an item instead. Unset or an empty list only: any id answers 422 with details[0].issue source_not_listable.",
  }),
  name: sessionNameSchema.optional().openapi({
    description:
      "1 to 64 characters. Another session may have the same name. Unset: the server names it from its kind or runtime and 4 hex characters.",
  }),
  expiresIn: z
    .number()
    .int()
    .min(MIN_SESSION_SECONDS)
    .max(MAX_SESSION_SECONDS)
    .optional()
    .openapi({
      description:
        "How long the session runs, in seconds from now. 5 minutes to 90 days.",
      example: 3600,
    }),
  expiresAt: z.iso.datetime({ offset: true }).optional().openapi({
    description:
      "ISO 8601. When the session stops. 5 minutes to 90 days ahead.",
  }),
  noExpiry: z.literal(true).optional().openapi({
    description: "true: the session runs until someone ends it.",
  }),
};

/** Paths of the three ways to say an end: at most one may be sent. */
const END_FIELDS = ["expiresIn", "expiresAt", "noExpiry"] as const;

/** Refuses a body that says the end more than once. */
export const atMostOneEnd = (
  body: Partial<Record<(typeof END_FIELDS)[number], unknown>>,
  ctx: z.RefinementCtx,
): void => {
  const sent = END_FIELDS.filter((field) => body[field] !== undefined);
  for (const field of sent.slice(1)) {
    ctx.addIssue({
      code: "custom",
      path: [field],
      message: "Send at most one of expiresIn, expiresAt and noExpiry.",
    });
  }
};

export const startAgentSessionBodySchema = z
  .object({
    vaultId: resourceId("The vault the session is on. One you can use.")
      .optional()
      .openapi({
        description:
          "The vault the session is on, by id. One you can use. Send this or vaultName. Only a machine may leave both out: the session is then on its own vault.",
      }),
    vaultName: z.string().trim().min(1).max(255).optional().openapi({
      description:
        "The vault by its name, any case, among the vaults you can use. Send this or vaultId. Two vaults of that name: 409. A name that none of the vaults you can use has: 404, whether or not another vault has it.",
    }),
    ...sessionServicesShape,
    kind: sessionLabelSchema.optional().openapi({
      description:
        "Which agent this is: a short lowercase label such as claude, codex or cursor. It never decides access.",
      example: "claude",
    }),
    provider: sessionLabelSchema.optional().openapi({
      description:
        "Where the agent runs: a short lowercase label. It never decides access.",
      example: "boat",
    }),
    runtime: sessionLabelSchema.optional().openapi({
      description:
        "What the agent runs on, for example docker or macos. A label.",
      example: "docker",
    }),
  })
  .strict()
  .superRefine((body, ctx) => {
    // Neither is for a machine only, which the start checks: the
    // body cannot know who sends it.
    if (body.vaultId !== undefined && body.vaultName !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["vaultId"],
        message: "Send exactly one of vaultId and vaultName.",
      });
    }
    atMostOneEnd(body, ctx);
  })
  .openapi("StartAgentSession", {
    description:
      "Send exactly one of vaultId and vaultName (a machine may send neither). Send at most one of expiresIn, expiresAt and noExpiry. None: the session runs for 1 hour.",
  });

export const changeAgentSessionBodySchema = z
  .object({
    name: sessionNameSchema.optional().openapi({
      description:
        "The new name. 1 to 64 characters. Another session may have the same name.",
    }),
    expiresIn: sessionServicesShape.expiresIn,
    expiresAt: sessionServicesShape.expiresAt,
    noExpiry: sessionServicesShape.noExpiry,
  })
  .strict()
  .superRefine((body, ctx) => {
    if (
      body.name === undefined &&
      END_FIELDS.every((field) => body[field] === undefined)
    ) {
      ctx.addIssue({
        code: "custom",
        path: [],
        message: "Send a name, a new end, or both.",
      });
    }
    atMostOneEnd(body, ctx);
  })
  .openapi("ChangeAgentSession", {
    description:
      "A new name, a new end, or both. Send at most one of expiresIn, expiresAt and noExpiry.",
  });

export const agentSessionQuerySchema = pageQuerySchema.extend({
  vault: resourceId("Only the sessions on this vault.").optional(),
  q: z.string().trim().min(1).max(100).optional().openapi({
    description: "Only sessions whose name contains this, any case.",
  }),
  status: z.enum(["live", "ended"]).optional().openapi({
    description:
      "live: only sessions that are not over, live or paused. ended: only sessions that are over, ended or expired. Unset: both.",
  }),
  service: resourceId(
    "Only the sessions that were given this service. Works together with vault, status and q. An id that names nothing you can see: an empty list.",
  ).optional(),
  identity: resourceId(
    "Only the sessions this identity started. One you cannot reach: 404.",
  ).optional(),
});

const serviceParams = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "id", in: "path" },
      description: "The session's id.",
    }),
  serviceId: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "serviceId", in: "path" },
      description: "The id of a service of the session's vault.",
    }),
});

const NOT_FOUND = errorJson(
  "No such session on a vault you can use. For an identity: no such session that it started.",
);
const NOT_LIVE = errorJson("The session is over: ended or expired.");
const NO_PEPPER = errorJson(
  "This server cannot make a token: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
);

export const listAgentSessionsRoute = v2Route({
  method: "get",
  path: "/agent-sessions",
  auth: "userOrIdentity",
  authOptions: SESSION_AUTH,
  summary: "List agent sessions",
  description:
    "The agent sessions on the vaults you can use, newest first. For an identity: only the sessions it started. A session that ended or expired stays listed for 30 days. Never a token. A vault named in ?vault= is fenced: 403 for one of your organization that you cannot use, 404 for any other. An identity named in ?identity= that you cannot reach is 404. A filter by a service you cannot see gives an empty page.",
  request: { query: agentSessionQuerySchema },
  responses: {
    200: {
      description: "One page of sessions.",
      content: {
        "application/json": { schema: pageSchema(agentSessionSummarySchema) },
      },
    },
    403: errorJson("You cannot use the vault in ?vault=."),
    404: errorJson(
      "No such vault in this organization, or no such identity that you can reach.",
    ),
  },
});

export const startAgentSessionRoute = v2Route({
  method: "post",
  path: "/agent-sessions",
  auth: "userOrIdentity",
  authOptions: SESSION_AUTH,
  idempotency: "refuse",
  summary: "Start an agent session",
  description:
    "Starts a session on one vault you can use, for the services you choose, and returns its token once. With an API key the session never ends after the key does: its end is moved in to the key's, and expiresAt in the answer says when. With a machine's auth key or a device key the session belongs to the machine or the device, not to the key: the key running out or being revoked does not end it. Deleting the machine or signing the device out does. A machine may leave out the vault, and a vault it names must be its own.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: startAgentSessionBodySchema } },
    },
  },
  responses: {
    201: {
      description: "The session, with its token shown once.",
      content: { "application/json": { schema: startedAgentSessionSchema } },
    },
    404: errorJson(
      "No such vault in this organization, no vault of that name among the ones you can use, or a service that is not in it.",
    ),
    403: errorJson(
      "You cannot use this vault (one of your organization, named by id), the key may not start a session, or the plan's limit of agent sessions that are not over (live or paused) is reached.",
    ),
    422: errorJson(
      "Not valid, or details[0].issue is source_not_listable: sourceIds is not empty (deprecated, secret managers are no longer added to sessions).",
    ),
    409: errorJson(
      "details[0].issue says why: ambiguous (vaultName names more than one vault: field vaultName) or no_access_record (the vault cannot take sessions: field vaultId).",
    ),
    503: NO_PEPPER,
  },
});

export const getAgentSessionRoute = v2Route({
  method: "get",
  path: "/agent-sessions/{id}",
  auth: "userOrIdentity",
  authOptions: SESSION_AUTH,
  summary: "Read an agent session",
  description: "One session with the services it may use. Never its token.",
  request: { params: idParams("The session's id.") },
  responses: {
    200: {
      description: "The session.",
      content: { "application/json": { schema: agentSessionSchema } },
    },
    404: NOT_FOUND,
  },
});

export const changeAgentSessionRoute = v2Route({
  method: "patch",
  path: "/agent-sessions/{id}",
  auth: "userOrIdentity",
  authOptions: SESSION_AUTH,
  summary: "Rename an agent session or move its end",
  description:
    "A session that is not over only (live or paused). A new end counts from now and replaces the old one. An identity changes only the sessions it started.",
  request: {
    params: idParams("The session's id."),
    body: {
      required: true,
      content: { "application/json": { schema: changeAgentSessionBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The session as it is now.",
      content: { "application/json": { schema: agentSessionSchema } },
    },
    404: NOT_FOUND,
    409: errorJson("The session is over (ended or expired)."),
  },
});

export const endAgentSessionRoute = v2Route({
  method: "delete",
  path: "/agent-sessions/{id}",
  auth: "userOrIdentity",
  authOptions: SESSION_AUTH,
  summary: "End an agent session",
  description:
    "Its token stops working at once. The session stays listed as ended for 30 days. Ending it again changes nothing. An identity ends only the sessions it started.",
  request: { params: idParams("The session's id.") },
  responses: {
    204: { description: "Ended." },
    404: NOT_FOUND,
  },
});

export const addAgentSessionServiceRoute = v2Route({
  method: "put",
  path: "/agent-sessions/{id}/services/{serviceId}",
  auth: "userOrIdentity",
  authOptions: SESSION_AUTH,
  summary: "Add a service to an agent session",
  description:
    "Lets a session that is not over (live or paused) use one more service of its vault. Adding one it already has changes nothing.",
  request: { params: serviceParams },
  responses: {
    204: { description: "The session may use it." },
    404: errorJson(
      "No such session on a vault you can use, or no such service in its vault (a secret manager's id too: they are no longer added to sessions).",
    ),
    409: NOT_LIVE,
  },
});

export const removeAgentSessionServiceRoute = v2Route({
  method: "delete",
  path: "/agent-sessions/{id}/services/{serviceId}",
  auth: "userOrIdentity",
  authOptions: SESSION_AUTH,
  summary: "Take a service away from an agent session",
  description:
    "The session can no longer use it. The service itself stays in the vault. Taking away one it does not have changes nothing.",
  request: { params: serviceParams },
  responses: {
    204: { description: "The session no longer has it." },
    404: NOT_FOUND,
    409: NOT_LIVE,
  },
});

/** The end a body names, as the service reads it. Unset: it named none. */
export const endOf = (body: {
  expiresIn?: number;
  expiresAt?: string;
  noExpiry?: true;
}): SessionEnd => {
  if (body.expiresIn !== undefined) return { in: body.expiresIn };
  if (body.expiresAt !== undefined) return { at: new Date(body.expiresAt) };
  if (body.noExpiry) return { never: true };
  return undefined;
};

/** A time on the wire: ISO 8601, or null. */
export const iso = (at: Date | null): string | null =>
  at?.toISOString() ?? null;

/** A session as a list and one read show it. Built field by field: never
 *  a token. */
export const toAgentSessionWire = (session: AgentSessionView) => ({
  id: session.id,
  name: session.name,
  vaultId: session.vaultId,
  vault: session.vault,
  kind: session.kind,
  provider: session.provider,
  runtime: session.runtime,
  status: session.status,
  startedBy: session.startedBy,
  services: session.services,
  serviceCount: session.serviceCount,
  requestCount: session.requestCount,
  requestCountCapped: session.requestCountCapped,
  createdAt: session.createdAt.toISOString(),
  expiresAt: iso(session.expiresAt),
  endedAt: iso(session.endedAt),
  lastUsedAt: iso(session.lastUsedAt),
});

/** Mounts `/agent-sessions` on the `/v2` app. */
export const registerAgentSessionRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listAgentSessionsRoute, async (c) => {
    const caller = callerOf(c);
    const query = c.req.valid("query");
    const scope = {
      list: "agent-sessions",
      organizationId: caller.organizationId,
      filters: {
        vault: query.vault,
        q: query.q,
        status: query.status,
        service: query.service,
        identity: query.identity,
      },
    };
    const rows = await listAgentSessions(
      caller,
      {
        vaultId: query.vault,
        q: query.q,
        status: query.status,
        serviceId: query.service,
        identityId: query.identity,
      },
      pageArgs(query, scope),
    );
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toAgentSessionWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(startAgentSessionRoute, async (c) => {
    const body = c.req.valid("json");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    const { session, token } = await startAgentSession(callerOf(c), {
      vaultId: body.vaultId,
      vaultName: body.vaultName,
      services: body.services,
      sourceIds: body.sourceIds,
      name: body.name,
      kind: body.kind,
      provider: body.provider,
      runtime: body.runtime,
      end: endOf(body),
    });
    // The answer shows the token once: no cache may keep it.
    c.header("Cache-Control", "no-store");
    return c.json(
      { ...toAgentSessionWire(session), token, gateway: agentGateway() },
      201,
    );
  });

  app.openapi(getAgentSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const session = await getAgentSession(callerOf(c), id);
    return c.json(toAgentSessionWire(session), 200);
  });

  app.openapi(changeAgentSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const session = await changeAgentSession(callerOf(c), id, {
      name: body.name,
      end: endOf(body),
    });
    return c.json(toAgentSessionWire(session), 200);
  });

  app.openapi(endAgentSessionRoute, async (c) => {
    const { id } = c.req.valid("param");
    await endAgentSession(callerOf(c), id);
    return c.body(null, 204);
  });

  app.openapi(addAgentSessionServiceRoute, async (c) => {
    const { id, serviceId } = c.req.valid("param");
    await addAgentSessionService(callerOf(c), id, serviceId);
    return c.body(null, 204);
  });

  app.openapi(removeAgentSessionServiceRoute, async (c) => {
    const { id, serviceId } = c.req.valid("param");
    await removeAgentSessionService(callerOf(c), id, serviceId);
    return c.body(null, 204);
  });
};
