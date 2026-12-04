import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { getVaultAgent, listVaultAgents } from "../../services/vault-service";
import type { VaultAgentView } from "../../services/vault-service";
import {
  AGENT_RUNTIMES,
  MAX_AGENT_NAME_LENGTH,
} from "../../services/agent-credential-service";
import type { AgentCreator } from "../../services/agent-credential-service";
import { AGENT_LABEL_REGEX } from "../../validations/agent";
import {
  connectAgentFrom,
  disconnectAgent,
  renameAgent,
} from "../../services/agent-connect-service";
import { assertVaultUsableForAgents } from "../../services/vault-agent-rule";
import type { AuthContext } from "../../providers/types";
import { agentGateway } from "../agent-gateway";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import {
  decodeCursor,
  pageArgs,
  pageQuerySchema,
  pageSchema,
  toPage,
} from "./cursor";
import { errorJson, errorResponse, idParams } from "./errors";
import { keySchema } from "./keys";
import { v2Route } from "./route";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2/agents`: the agents on the vaults the caller can use, and connecting
 * one. An agent's credential is in the connect answer only, and no read
 * returns it.
 */

/**
 * A provider: a short lowercase name for where an agent runs or what it
 * is. A label only. It never decides access.
 */
export const providerSchema = z
  .string()
  .regex(
    AGENT_LABEL_REGEX,
    "Use 1 to 32 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.",
  );

const providerField = providerSchema.nullable().openapi({
  description:
    "The agent's provider: a short lowercase label. It never decides access. null: not known.",
  example: "boat",
});

/** Who made an agent. A label: nothing is allowed or refused by it. */
export const agentCreatedBySchema = z
  .object({
    via: z.enum(["key", "session", "connect", "signup"]).openapi({
      description:
        "key: an API key. session: a person in the dashboard. connect: a connect token. signup: a sign-up the agent started.",
    }),
    person: z.string().nullable().openapi({
      description:
        "The member's name, else their email. For connect: the person who made the token. null: not known.",
    }),
    keyName: z.string().nullable().openapi({
      description:
        "The API key's name: for key, and for connect when a key made the token. null otherwise.",
    }),
    yourKey: z
      .object({
        id: z.string(),
        login: z.boolean().openapi({
          description: "true: the key was made by `onecli login`.",
        }),
        agentKind: keySchema.shape.agentKind,
        live: z.boolean().openapi({
          description:
            "true: the key still works, not revoked and not expired. Its holder can connect the agent again until you revoke it (DELETE /v2/keys/{id}).",
        }),
      })
      .nullable()
      .openapi({
        description:
          "For key, when that key is your own. null otherwise, so another person's key id is never told.",
      }),
  })
  .openapi("AgentCreatedBy");

/** The vault an agent is on, named as the vaults list names it. */
export const agentVaultSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    personal: z.boolean().openapi({
      description:
        "Whether it is your personal vault. Nobody sees another person's.",
    }),
    logoUrl: z.string().nullable().openapi({
      description:
        "The URL of the vault's image, as the vault's own answer gives it. null: it has none.",
    }),
  })
  .openapi("AgentVault", {
    description:
      "The agent's vault: its vaultId, with the name the vault list shows.",
  });

export const agentSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    vaultId: z.string(),
    vault: agentVaultSchema,
    runtime: z.string().nullable().openapi({
      description: "What the agent runs on. null: not known yet.",
    }),
    provider: providerField,
    kind: providerSchema.nullable().openapi({
      description:
        "Which agent this is, as it said itself when it connected: a short lowercase label such as claude, codex or cursor. It never decides access. null: not known.",
      example: "claude",
    }),
    createdBy: agentCreatedBySchema.nullable().openapi({
      description: "Who made the agent. null: an agent from before 3.0.",
    }),
    lastSeenAt: z.string().nullable().openapi({
      description:
        "ISO 8601. The agent's newest request through the gateway in the last 30 days. null: none in that time.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    expiresAt: z.string().nullable().openapi({
      description:
        "ISO 8601. When the agent's credential stops by itself. null: it stops only when the agent is disconnected.",
    }),
    status: z.enum(["active", "expired"]).openapi({
      description:
        "expired: the credential's expiry has passed. The agent stays listed.",
    }),
  })
  .openapi("Agent");

/** The header a place sends the credential it already holds in. */
export const HELD_CREDENTIAL_HEADER = "OneCLI-Agent-Credential";

/**
 * Where an agent sends its calls: the one shape every agent answer uses
 * (POST /v2/agents, the sign-up collect, GET /v2/agents/me). The scheme is
 * https where the gateway ends TLS for agents (hosted), else http.
 */
export const gatewaySchema = z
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
  .openapi("AgentGateway", {
    description:
      "Where the agent reaches the gateway. Build the proxy URL from this and decide nothing yourself.",
  });

const connectedBase = agentSchema
  .omit({ vault: true, lastSeenAt: true, status: true, createdBy: true })
  .extend({
    gateway: gatewaySchema,
  });

/** The agent a place is connected as already. Never its credential. */
export const keptAgentSchema = connectedBase.openapi("KeptAgent");

export const createdAgentSchema = connectedBase
  .extend({
    credential: z.string().openapi({
      description:
        "The agent's credential (oc_agent_...). Shown here once. Store it now: it cannot be read again.",
      example: "oc_agent_exampleexampl_example",
    }),
  })
  .openapi("CreatedAgent");

/** An agent's name: 1 to 64 characters, no control characters. */
export const agentNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_AGENT_NAME_LENGTH)
  // The control characters (Unicode Cc) spelled out, with no regex flag:
  // an OpenAPI pattern cannot carry one (see `pattern-flags.ts`).
  // eslint-disable-next-line no-control-regex -- refusing them is the point
  .regex(/^[^\x00-\x1F\x7F-\x9F]+$/, "Use no control characters.");

export const createAgentBodySchema = z
  .object({
    vaultId: z.string().min(1).max(64).optional().openapi({
      description:
        "The vault to connect to. Required with a key or a session. Not taken with a connect token, whose vault is fixed.",
    }),
    name: agentNameSchema.optional().openapi({
      description:
        "1 to 64 characters. Unset: the server names the agent after host, or from the runtime and 4 hex characters. With a one-use connect token that fixes a name, the token's is used.",
    }),
    host: agentNameSchema.optional().openapi({
      description:
        "The machine's host name. With no name, the agent is named after it (with 4 hex characters added when that name is taken on the vault).",
    }),
    runtime: z.enum(AGENT_RUNTIMES).default("linux").openapi({
      description:
        "What the agent runs on: docker for a container, else the machine's system. Default: linux.",
    }),
    provider: providerSchema.optional().openapi({
      description:
        "The agent's provider: a short lowercase label that never decides access. With a one-use connect token that fixes a provider, the token's is used.",
      example: "boat",
    }),
    kind: providerSchema.optional().openapi({
      description:
        "Which agent this is: a short lowercase label such as claude, codex or cursor. It never decides access.",
      example: "claude",
    }),
    expiresAt: z.string().datetime({ offset: true }).optional().openapi({
      description:
        "ISO 8601, at least 5 minutes and at most 90 days ahead. Unset: no expiry.",
    }),
    replace: z.boolean().default(false).openapi({
      description:
        "Used only when the OneCLI-Agent-Credential header names an agent on another vault. true: disconnect that agent and connect a new one here.",
    }),
  })
  .strict()
  .openapi("CreateAgent");

export const renameAgentBodySchema = z
  .object({
    name: agentNameSchema.openapi({
      description: "The new name. 1 to 64 characters.",
    }),
  })
  .strict()
  .openapi("RenameAgent");

const agentQuerySchema = pageQuerySchema.extend({
  vault: z.string().min(1).max(64).optional().openapi({
    description: "Only the agents on this vault.",
  }),
  q: z.string().trim().min(1).max(100).optional().openapi({
    description: "Only agents whose name contains this, any case.",
  }),
  createdBy: z.literal("me").optional().openapi({
    description:
      "me: only the agents you made. With an API key: the agents that key made, itself or through a one-use connect token it made. Signed in: the agents you made, with any key or connect token of yours.",
  }),
  since: z.iso.datetime({ offset: true }).optional().openapi({
    description: "Only the agents made at or after this time. ISO 8601.",
    example: "2026-12-01T09:00:00Z",
  }),
});

const toWire = (agent: VaultAgentView): z.infer<typeof agentSchema> => ({
  id: agent.id,
  name: agent.name,
  vaultId: agent.vaultId,
  vault: {
    id: agent.vault.id,
    name: agent.vault.name,
    personal: agent.vault.personal,
    logoUrl: agent.vault.logoUrl,
  },
  runtime: agent.runtime,
  provider: agent.provider,
  kind: agent.kind,
  createdBy: agent.createdBy,
  lastSeenAt: agent.lastSeenAt?.toISOString() ?? null,
  createdAt: agent.createdAt.toISOString(),
  expiresAt: agent.expiresAt?.toISOString() ?? null,
  status: agent.status,
});

export const createAgentRoute = v2Route({
  method: "post",
  path: "/agents",
  auth: "connect",
  authOptions: VAULT_AUTH,
  idempotency: "refuse",
  summary: "Connect an agent",
  description:
    "Connects one new agent to a vault and returns its credential once. Called with a connect token of the vault (the vault is the token's), or by a person with a key that has manage and a vaultId. A one-use connect token connects one agent and then stops: a second call with it is 401, as for a token that expired or was turned off. A place that already holds an agent's credential sends it in OneCLI-Agent-Credential: one place holds one agent, on one vault.",
  parameters: [
    {
      name: HELD_CREDENTIAL_HEADER,
      in: "header",
      required: false,
      schema: { type: "string", maxLength: 255 },
      description:
        "Optional. The agent credential this place already holds. On this vault: 200 with that agent and nothing made. On another vault: 409, or with replace that agent is disconnected and a new one is made. A credential that no longer works, or is not known, is ignored.",
    },
  ],
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createAgentBodySchema } },
    },
  },
  responses: {
    200: {
      description:
        "This place is connected to this vault already. The agent, with no credential: the place holds it.",
      content: { "application/json": { schema: keptAgentSchema } },
    },
    201: {
      description: "The new agent, with its credential shown once.",
      content: { "application/json": { schema: createdAgentSchema } },
    },
    404: errorJson("No such vault that you can use."),
    409: errorJson(
      "An agent with this name is already connected to this vault, the vault is from before 3.0 and has not been moved yet, this place holds an agent on another vault (details: agent_on_other_vault), or another call disconnected that agent first.",
    ),
    503: errorJson(
      "This server cannot make a credential: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
    ),
  },
});

/** Who a person is, as the maker of an agent. */
const personCreator = (auth: AuthContext): AgentCreator =>
  auth.scope === "session"
    ? { kind: "session", userId: auth.userId, userEmail: auth.userEmail }
    : {
        kind: "key",
        userId: auth.userId,
        userEmail: auth.userEmail,
        // Every key is a row with an id of its own, so the fallback is
        // never taken: it only fills the type.
        keyId: auth.keyId ?? "older-key",
      };

export const listAgentsRoute = v2Route({
  method: "get",
  path: "/agents",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List agents",
  description:
    "The agents on the vaults you can use, newest first. Never an agent's credential.",
  request: { query: agentQuerySchema },
  responses: {
    200: {
      description: "One page of agents.",
      content: { "application/json": { schema: pageSchema(agentSchema) } },
    },
    403: errorJson("You cannot use the vault in ?vault=."),
    404: errorJson("No such vault in this organization."),
  },
});

export const getAgentRoute = v2Route({
  method: "get",
  path: "/agents/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read an agent",
  description: "One agent on a vault you can use.",
  request: { params: idParams("The agent's id.") },
  responses: {
    200: {
      description: "The agent.",
      content: { "application/json": { schema: agentSchema } },
    },
    403: errorJson("You cannot use this agent's vault."),
    404: errorJson("No such agent in this organization."),
  },
});

export const renameAgentRoute = v2Route({
  method: "patch",
  path: "/agents/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Rename an agent",
  description:
    "Renames an agent on a vault you can use. Nothing else about the agent changes.",
  request: {
    params: idParams("The agent's id."),
    body: {
      required: true,
      content: { "application/json": { schema: renameAgentBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The renamed agent.",
      content: { "application/json": { schema: agentSchema } },
    },
    403: errorJson("You cannot use this agent's vault."),
    404: errorJson("No such agent in this organization."),
    409: errorJson(
      "An agent with this name is already connected to this vault.",
    ),
  },
});

export const disconnectAgentRoute = v2Route({
  method: "delete",
  path: "/agents/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Disconnect an agent",
  description:
    "Disconnects an agent on a vault you can use. Its credential stops working, it leaves the vault's list, and its name is free again. This cannot be undone: connect the agent again to get a new credential.",
  request: { params: idParams("The agent's id.") },
  responses: {
    204: { description: "Disconnected." },
    403: errorJson("You cannot use this agent's vault."),
    404: errorJson("No such agent in this organization."),
  },
});

export const registerAgentRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(createAgentRoute, async (c) => {
    const body = c.req.valid("json");
    const token = c.get("connectToken");
    let organizationId: string;
    let vaultId: string;
    let creator: AgentCreator;
    let person: AuthContext | undefined;
    if (token) {
      // The token's vault, and no other: a body that names one is refused,
      // even when it names the same one.
      if (body.vaultId !== undefined) {
        return errorResponse(
          c,
          "validation_failed",
          "The request is not valid.",
          [
            {
              field: "vaultId",
              issue: "not_allowed",
              message:
                "A connect token connects to its own vault. Send no vaultId.",
            },
          ],
        );
      }
      organizationId = token.organizationId;
      vaultId = token.vaultId;
      creator = { kind: "connect", token };
    } else {
      const auth = c.get("auth");
      if (body.vaultId === undefined) {
        return errorResponse(
          c,
          "validation_failed",
          "The request is not valid.",
          [
            {
              field: "vaultId",
              issue: "required",
              message: "Say which vault to connect the agent to.",
            },
          ],
        );
      }
      // 404 for a vault the person cannot use, as for another organization's.
      await assertVaultUsableForAgents(auth, body.vaultId);
      organizationId = auth.organizationId;
      vaultId = body.vaultId;
      creator = personCreator(auth);
      person = auth;
    }
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    const result = await connectAgentFrom({
      input: {
        organizationId,
        vaultId,
        // What a one-use token fixes wins over what its holder sends: the
        // one who made the token decides, not the new agent.
        name: token?.agentName ?? body.name,
        host: body.host,
        runtime: body.runtime,
        provider: token?.provider ?? body.provider,
        kind: body.kind,
        expiresAt:
          body.expiresAt === undefined ? undefined : new Date(body.expiresAt),
        creator,
      },
      heldCredential: c.req.header(HELD_CREDENTIAL_HEADER),
      replace: body.replace,
      person,
    });
    if (result.kind === "token_stopped") {
      return errorResponse(c, "unauthenticated", "Invalid API key or token.");
    }
    if (result.kind === "other_vault") {
      const where = result.vaultName ?? "another vault";
      return errorResponse(
        c,
        "conflict",
        "This agent is connected to another vault.",
        [
          {
            field: HELD_CREDENTIAL_HEADER,
            issue: "agent_on_other_vault",
            message: `This agent is connected to ${where}. Send replace: true to move it to this vault.`,
          },
        ],
      );
    }
    const { agent } = result;
    const shared = {
      id: agent.id,
      name: agent.name,
      vaultId: agent.vaultId,
      runtime: agent.runtime,
      provider: agent.provider,
      kind: agent.kind,
      createdAt: agent.createdAt.toISOString(),
      expiresAt: agent.expiresAt?.toISOString() ?? null,
      gateway: agentGateway(),
    };
    if (result.kind === "kept") return c.json(shared, 200);
    return c.json({ ...shared, credential: result.agent.credential }, 201);
  });

  app.openapi(listAgentsRoute, async (c) => {
    const auth = c.get("auth");
    const query = c.req.valid("query");
    const scope = {
      list: "agents",
      organizationId: auth.organizationId,
      filters: {
        vault: query.vault,
        q: query.q,
        createdBy: query.createdBy,
        since: query.since,
      },
    };
    const rows = await listVaultAgents(
      auth,
      {
        vaultId: query.vault,
        q: query.q,
        since: query.since ? new Date(query.since) : undefined,
        // A key answers for itself only, an old one too. A session answers
        // for its person.
        madeBy:
          query.createdBy === "me"
            ? { userId: auth.userId, keyId: auth.keyId }
            : undefined,
      },
      pageArgs(query, scope),
      query.cursor ? decodeCursor(query.cursor, scope) : undefined,
    );
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(getAgentRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(toWire(await getVaultAgent(c.get("auth"), id)), 200);
  });

  app.openapi(renameAgentRoute, async (c) => {
    const { id } = c.req.valid("param");
    const { name } = c.req.valid("json");
    return c.json(toWire(await renameAgent(c.get("auth"), id, name)), 200);
  });

  app.openapi(disconnectAgentRoute, async (c) => {
    const { id } = c.req.valid("param");
    await disconnectAgent(c.get("auth"), id);
    return c.body(null, 204);
  });
};
