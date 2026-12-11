import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "../../services/audit-service";
import {
  createAuthKeyInTx,
  listAuthKeys,
  revokeAuthKeyInTx,
  revokeOwnAuthKeyInTx,
} from "../../services/auth-key-service";
import {
  MAX_AUTH_KEY_NAME_LENGTH,
  type AuthKeyView,
} from "../../services/auth-key-service";
import { ServiceError } from "../../services/errors";
import {
  IDENTITY_KINDS,
  MAX_IDENTITY_DESCRIPTION_LENGTH,
  MAX_IDENTITY_NAME_LENGTH,
  assertMayAddIdentity,
  assertMayChangeIdentity,
  changeIdentityInTx,
  changeableIdentity,
  createIdentityInTx,
  deleteIdentityInTx,
  getIdentity,
  getOwnIdentity,
  listOwnComputers,
  listVaultIdentities,
  readableIdentity,
} from "../../services/identity-service";
import type {
  IdentityView,
  ReadableIdentity,
} from "../../services/identity-service";
import { MAX_KEY_EXPIRY_DAYS, keyEndsAt } from "../key-rules";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import {
  pageArgs,
  pageQuerySchema,
  pageSchema,
  toPage,
  type PageScope,
} from "./cursor";
import { errorJson, errorResponse, idParams } from "./errors";
import { identityOf } from "./caller";
import { v2Route } from "./route";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2` identities and their auth keys. An identity holds auth keys
 * (`oc_auth_...`) and starts agent sessions on the vaults it reaches. A
 * vault's identity is made here. A computer is made only by `onecli login`:
 * no route here makes one, or an auth key for one.
 *
 * An identity of another organization, and one the caller cannot reach,
 * are 404. The token is in the create answer only, and that call refuses
 * `Idempotency-Key`, so no copy is stored.
 */

export const identitySchema = z
  .object({
    id: z.string(),
    kind: z.enum(IDENTITY_KINDS).openapi({
      description:
        "vault: it belongs to one vault and reaches that vault. computer: a person's computer, made by onecli login, which reaches the vaults its person can use.",
    }),
    name: z.string(),
    description: z.string().nullable(),
    vaultId: z.string().nullable().openapi({
      description: "The vault of a vault's identity. null for a computer.",
    }),
    owner: z
      .object({ id: z.string(), name: z.string(), email: z.string() })
      .nullable()
      .openapi({
        description: "A computer's person. null for a vault's identity.",
      }),
    paused: z.boolean().openapi({
      description:
        "true: a person paused it. Its auth keys are refused and its agent sessions are paused, until it is turned on again.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    lastUsedAt: z.string().nullable().openapi({
      description: "ISO 8601, to the minute. null: never used.",
    }),
    authKeyCount: z.number().int().openapi({
      description: "Its auth keys that are neither revoked nor run out.",
    }),
    liveSessionCount: z.number().int().openapi({
      description: "The agent sessions it started that are not over.",
    }),
    createdBy: z
      .object({
        person: z.string().nullable().openapi({
          description:
            "The name of who made it, or their email. null: the account is gone, or an identity reads itself.",
        }),
        keyName: z.string().nullable().openapi({
          description:
            "The name of the API key that made it. null: a person made it in the dashboard, onecli login did (a sign-in's auth key has no API key behind it), or an identity reads itself.",
        }),
      })
      .openapi({
        description:
          "Names only: never a key's id. An identity is shown no people: when it reads itself (GET /v2/identity) both are null.",
      }),
    canChange: z.boolean().openapi({
      description:
        "Whether you may rename, pause, turn on and delete it, and for a vault's identity make and revoke its auth keys. Always false when an identity reads itself.",
    }),
  })
  .openapi("Identity");

export const authKeySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    expiresAt: z.string().openapi({
      description: "ISO 8601. An auth key always ends.",
    }),
    lastUsedAt: z.string().nullable().openapi({
      description: "ISO 8601, to the minute. null: never used.",
    }),
  })
  .openapi("AuthKey");

export const createdAuthKeySchema = authKeySchema
  .extend({
    key: z.string().openapi({
      description:
        "The auth key itself (oc_auth_...). Shown here once. Store it now: it cannot be read again.",
      example: "oc_auth_exampleexampl_example",
    }),
  })
  .openapi("CreatedAuthKey");

const nameSchema = z.string().trim().min(1).max(MAX_IDENTITY_NAME_LENGTH);
const descriptionSchema = z
  .string()
  .trim()
  .max(MAX_IDENTITY_DESCRIPTION_LENGTH);

/** Strict: a field it does not know, such as `kind`, is refused, so nobody
 *  believes this call made a computer. */
export const createIdentityBodySchema = z
  .object({ name: nameSchema, description: descriptionSchema.optional() })
  .strict()
  .openapi("CreateIdentity");

export const updateIdentityBodySchema = z
  .object({
    name: nameSchema.optional(),
    description: descriptionSchema.nullable().optional().openapi({
      description: "null or empty: no description.",
    }),
    paused: z.boolean().optional().openapi({
      description: "true: pause it. false: turn it on again.",
    }),
  })
  .strict()
  .openapi("UpdateIdentity");

export const createAuthKeyBodySchema = z
  .object({
    name: z.string().trim().min(1).max(MAX_AUTH_KEY_NAME_LENGTH),
    expiresInDays: z
      .number()
      .int()
      .min(1)
      .max(MAX_KEY_EXPIRY_DAYS)
      .optional()
      .openapi({ description: "1 to 365. Unset: 90 days. There is no never." }),
  })
  .strict()
  .openapi("CreateAuthKey");

const ownIdentitySchema = z
  .object({
    identity: identitySchema,
    organization: z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string().nullable(),
    }),
    authKey: z
      .object({
        id: z.string(),
        name: z.string(),
        expiresAt: z.string().openapi({ description: "ISO 8601." }),
      })
      .openapi({ description: "The auth key this call was made with." }),
  })
  .openapi("OwnIdentity");

const authKeyParams = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "id", in: "path" },
      description: "The identity's id.",
    }),
  keyId: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "keyId", in: "path" },
      description: "The auth key's id.",
    }),
});

const NO_IDENTITY = "No such identity that you can reach.";

/** Field by field: nothing a view gains later goes out unseen. */
const toWire = (identity: IdentityView): z.infer<typeof identitySchema> => ({
  id: identity.id,
  kind: identity.kind,
  name: identity.name,
  description: identity.description,
  vaultId: identity.vaultId,
  owner: identity.owner,
  paused: identity.paused,
  createdAt: identity.createdAt.toISOString(),
  lastUsedAt: identity.lastUsedAt?.toISOString() ?? null,
  authKeyCount: identity.authKeyCount,
  liveSessionCount: identity.liveSessionCount,
  createdBy: identity.createdBy,
  canChange: identity.canChange,
});

const authKeyToWire = (key: AuthKeyView): z.infer<typeof authKeySchema> => ({
  id: key.id,
  name: key.name,
  createdAt: key.createdAt.toISOString(),
  expiresAt: key.expiresAt.toISOString(),
  lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
});

/** The vault an identity's audit row carries: a computer's row has none. */
const vaultOf = (identity: ReadableIdentity): string | undefined =>
  identity.owner.kind === "vault" ? identity.owner.vaultId : undefined;

export const listVaultIdentitiesRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/identities",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List a vault's identities",
  description:
    "One vault's identities, newest first. kind=vault (the default): the identities that belong to the vault. kind=computer: the computers of the people who can use the vault. Never an auth key.",
  request: {
    params: idParams("The vault's id."),
    query: pageQuerySchema.extend({
      kind: z.enum(IDENTITY_KINDS).default("vault").openapi({
        description: "Which list. Default: vault.",
      }),
    }),
  },
  responses: {
    200: {
      description: "One page of identities.",
      content: { "application/json": { schema: pageSchema(identitySchema) } },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const createIdentityRoute = v2Route({
  method: "post",
  path: "/vaults/{id}/identities",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Make an identity for a vault",
  description:
    "Makes an identity that belongs to this vault and reaches it. It has no auth key yet: make one with POST /v2/identities/{id}/auth-keys. Only who manages the vault may. A computer is never made here: onecli login makes it.",
  request: {
    params: idParams("The vault's id."),
    body: {
      required: true,
      content: { "application/json": { schema: createIdentityBodySchema } },
    },
  },
  responses: {
    201: {
      description: "The new identity.",
      content: { "application/json": { schema: identitySchema } },
    },
    403: errorJson("You can use this vault and may not manage it."),
    404: errorJson("No such vault in this organization."),
    409: errorJson(
      "The vault already has an identity with this name. The first detail's issue is name_taken.",
    ),
  },
});

export const getIdentityRoute = v2Route({
  method: "get",
  path: "/identities/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read an identity",
  description:
    "One identity. A vault's identity: for whoever can use the vault. A computer: for its person, an organization admin, and whoever can use a vault its person can use.",
  request: { params: idParams("The identity's id.") },
  responses: {
    200: {
      description: "The identity.",
      content: { "application/json": { schema: identitySchema } },
    },
    404: errorJson(NO_IDENTITY),
  },
});

export const updateIdentityRoute = v2Route({
  method: "patch",
  path: "/identities/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Rename, describe, pause or turn on an identity",
  description:
    "A vault's identity: for whoever manages the vault. A computer: for its person or an organization admin. Pausing refuses its auth keys and pauses its agent sessions at once. Turning it on brings back the same keys and the sessions that are not over.",
  request: {
    params: idParams("The identity's id."),
    body: {
      required: true,
      content: { "application/json": { schema: updateIdentityBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The identity, as it is now.",
      content: { "application/json": { schema: identitySchema } },
    },
    403: errorJson("You can read this identity and may not change it."),
    404: errorJson(NO_IDENTITY),
    409: errorJson(
      "Its owner already has an identity with this name. The first detail's issue is name_taken.",
    ),
  },
});

export const deleteIdentityRoute = v2Route({
  method: "delete",
  path: "/identities/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Delete an identity",
  description:
    "Deletes it for good. Its auth keys are revoked and the agent sessions it started are ended, at once. Who may: as for PATCH.",
  request: { params: idParams("The identity's id.") },
  responses: {
    204: { description: "Deleted." },
    403: errorJson("You can read this identity and may not change it."),
    404: errorJson(NO_IDENTITY),
  },
});

export const listAuthKeysRoute = v2Route({
  method: "get",
  path: "/identities/{id}/auth-keys",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List an identity's auth keys",
  description:
    "Its auth keys, newest first: the live ones and the ones that ran out. A revoked key is not listed. Never the key itself.",
  request: { params: idParams("The identity's id."), query: pageQuerySchema },
  responses: {
    200: {
      description: "One page of auth keys.",
      content: { "application/json": { schema: pageSchema(authKeySchema) } },
    },
    404: errorJson(NO_IDENTITY),
  },
});

export const createAuthKeyRoute = v2Route({
  method: "post",
  path: "/identities/{id}/auth-keys",
  auth: "user",
  authOptions: VAULT_AUTH,
  idempotency: "refuse",
  summary: "Make an auth key for a vault's identity",
  description:
    "Makes an auth key and returns it once. For whoever manages the identity's vault. An identity may hold several live auth keys. A computer's auth key is made only by onecli login: 409 here.",
  request: {
    params: idParams("The identity's id."),
    body: {
      required: true,
      content: { "application/json": { schema: createAuthKeyBodySchema } },
    },
  },
  responses: {
    201: {
      description: "The new auth key, with the key itself shown once.",
      content: { "application/json": { schema: createdAuthKeySchema } },
    },
    403: errorJson("You can read this identity and may not change it."),
    404: errorJson(NO_IDENTITY),
    409: errorJson(
      "The identity already has a live auth key with this name (the first detail's issue is name_taken), or it is a computer.",
    ),
    503: errorJson(
      "This server cannot make keys: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
    ),
  },
});

export const deleteAuthKeyRoute = v2Route({
  method: "delete",
  path: "/identities/{id}/auth-keys/{keyId}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Revoke an auth key",
  description:
    "Turns one auth key off for good. It stops at once. The agent sessions it started keep running, unless endSessions=true. Who may: as for PATCH on the identity.",
  request: {
    params: authKeyParams,
    query: z.object({
      endSessions: z.enum(["true", "false"]).optional().openapi({
        description:
          "true: also end the agent sessions this auth key started. Left out: false.",
      }),
    }),
  },
  responses: {
    204: { description: "Revoked." },
    403: errorJson("You can read this identity and may not change it."),
    404: errorJson("No such identity that you can reach, or no such key."),
  },
});

export const listComputersRoute = v2Route({
  method: "get",
  path: "/computers",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List your computers",
  description:
    "Your own computers in this organization, newest first: the identities onecli login made for you. Read, pause and remove one through /v2/identities/{id}. A key made for one vault is refused (403): a computer belongs to no vault.",
  request: { query: pageQuerySchema },
  responses: {
    200: {
      description: "One page of identities, each of kind computer.",
      content: { "application/json": { schema: pageSchema(identitySchema) } },
    },
  },
});

export const getOwnIdentityRoute = v2Route({
  method: "get",
  path: "/identity",
  auth: "identity",
  summary: "Read the identity you call as",
  description:
    "For an auth key: its identity, its organization, and the auth key that called. The vaults it reaches are listed by GET /v2/vaults. An identity is shown no people, so createdBy names nobody here.",
  responses: {
    200: {
      description: "The identity, its organization and the calling auth key.",
      content: { "application/json": { schema: ownIdentitySchema } },
    },
  },
});

export const revokeOwnAuthKeyRoute = v2Route({
  method: "delete",
  path: "/identity/auth-key",
  auth: "identity",
  summary: "Revoke the auth key you call with",
  description:
    "Turns off for good the auth key this call is made with, when onecli login made it (a computer's). It stops at once. The agent sessions it started keep running. A vault's identity's auth key is refused with 409, since it may be in use somewhere else: a person revokes it.",
  responses: {
    204: { description: "Revoked." },
    409: errorJson("This auth key was not made by onecli login."),
  },
});

/** Mounts the identity and auth key routes on the `/v2` app. */
export const registerIdentityRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listVaultIdentitiesRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const scope: PageScope = {
      list: `vault-identities:${query.kind}`,
      organizationId: auth.organizationId,
      filters: { vault: id },
    };
    const rows = await listVaultIdentities(
      auth,
      id,
      query.kind,
      pageArgs(query, scope),
    );
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(createIdentityRoute, async (c) => {
    const auth = c.get("auth");
    const { id: vaultId } = c.req.valid("param");
    const body = c.req.valid("json");
    await assertMayAddIdentity(auth, vaultId);
    const made = await withAuditTx(
      (tx) =>
        createIdentityInTx(tx, {
          organizationId: auth.organizationId,
          vaultId,
          name: body.name,
          description: body.description ?? null,
          createdByUserId: auth.userId,
          createdByKeyId: auth.keyId ?? null,
        }),
      (identity) => ({
        organizationId: auth.organizationId,
        workspaceId: vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.IDENTITY,
        source: AUDIT_SOURCE.API,
        metadata: {
          identityId: identity.id,
          name: identity.name,
          kind: "vault",
          vaultId,
          viaKeyId: auth.keyId ?? null,
        },
      }),
    );
    return c.json(toWire(await getIdentity(auth, made.id)), 201);
  });

  app.openapi(getIdentityRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(toWire(await getIdentity(c.get("auth"), id)), 200);
  });

  app.openapi(updateIdentityRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const identity = await changeableIdentity(auth, id);
    await withAuditTx(
      (tx) => changeIdentityInTx(tx, identity, body, new Date()),
      (changed) => ({
        organizationId: auth.organizationId,
        workspaceId: vaultOf(identity),
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.IDENTITY,
        source: AUDIT_SOURCE.API,
        metadata: {
          identityId: changed.id,
          name: changed.name,
          kind: identity.owner.kind,
          ...(changed.name !== changed.previousName
            ? { previousName: changed.previousName }
            : {}),
          ...(changed.paused !== changed.wasPaused
            ? { paused: changed.paused }
            : {}),
          viaKeyId: auth.keyId ?? null,
        },
      }),
    );
    return c.json(toWire(await getIdentity(auth, id)), 200);
  });

  app.openapi(deleteIdentityRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const identity = await changeableIdentity(auth, id);
    await withAuditTx(
      (tx) => deleteIdentityInTx(tx, identity, new Date()),
      (gone) => ({
        organizationId: auth.organizationId,
        workspaceId: vaultOf(identity),
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.IDENTITY,
        source: AUDIT_SOURCE.API,
        metadata: {
          identityId: gone.identity.id,
          name: gone.identity.name,
          kind: identity.owner.kind,
          revokedAuthKeys: gone.revokedAuthKeyCount,
          endedSessions: gone.endedSessionCount,
          viaKeyId: auth.keyId ?? null,
        },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(listAuthKeysRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const identity = await readableIdentity(auth, id);
    const scope: PageScope = {
      list: "auth-keys",
      organizationId: auth.organizationId,
      filters: { identity: identity.id },
    };
    const rows = await listAuthKeys(identity, pageArgs(query, scope));
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(authKeyToWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(createAuthKeyRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    // Not found first, then the one answer for a computer, then who may.
    const identity = await readableIdentity(auth, id);
    if (identity.owner.kind === "computer") {
      throw new ServiceError(
        "CONFLICT",
        "A computer's auth key is made by onecli login.",
      );
    }
    await assertMayChangeIdentity(auth, identity);
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    // Fail closed: the key and its audit row commit together.
    const { key, token } = await withAuditTx(
      (tx) =>
        createAuthKeyInTx(tx, {
          identity,
          name: body.name,
          expiresAt: keyEndsAt(body.expiresInDays),
          createdByUserId: auth.userId,
          createdByKeyId: auth.keyId ?? null,
        }),
      (made) => ({
        organizationId: auth.organizationId,
        workspaceId: vaultOf(identity),
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.AUTH_KEY,
        source: AUDIT_SOURCE.API,
        // Ids and names only: never the key.
        metadata: {
          authKeyId: made.key.id,
          name: made.key.name,
          identityId: identity.id,
          identityName: identity.name,
          expiresAt: made.key.expiresAt.toISOString(),
          viaKeyId: auth.keyId ?? null,
        },
      }),
    );
    return c.json({ ...authKeyToWire(key), key: token }, 201);
  });

  app.openapi(deleteAuthKeyRoute, async (c) => {
    const auth = c.get("auth");
    const { id, keyId } = c.req.valid("param");
    const endSessions = c.req.valid("query").endSessions === "true";
    const identity = await changeableIdentity(auth, id);
    await withAuditTx(
      (tx) =>
        revokeAuthKeyInTx(tx, identity, keyId, { endSessions }, new Date()),
      (key) => ({
        organizationId: auth.organizationId,
        workspaceId: vaultOf(identity),
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.AUTH_KEY,
        source: AUDIT_SOURCE.API,
        metadata: {
          authKeyId: key.id,
          name: key.name,
          identityId: identity.id,
          identityName: identity.name,
          endedSessions: key.endedSessionCount,
          viaKeyId: auth.keyId ?? null,
        },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(listComputersRoute, async (c) => {
    const auth = c.get("auth");
    const query = c.req.valid("query");
    const scope: PageScope = {
      list: "computers",
      organizationId: auth.organizationId,
      filters: { user: auth.userId },
    };
    const rows = await listOwnComputers(auth, pageArgs(query, scope));
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(getOwnIdentityRoute, async (c) => {
    const { identity, organization, authKey } = await getOwnIdentity(
      identityOf(c),
    );
    return c.json(
      {
        identity: toWire(identity),
        organization,
        authKey: {
          id: authKey.id,
          name: authKey.name,
          expiresAt: authKey.expiresAt.toISOString(),
        },
      },
      200,
    );
  });

  app.openapi(revokeOwnAuthKeyRoute, async (c) => {
    const principal = identityOf(c);
    await withAuditTx(
      (tx) => revokeOwnAuthKeyInTx(tx, principal, new Date()),
      (key) => ({
        // A computer's key: its row names the organization only.
        organizationId: principal.organizationId,
        identityId: principal.identityId,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.AUTH_KEY,
        source: AUDIT_SOURCE.API,
        metadata: {
          authKeyId: key.id,
          name: key.name,
          identityId: principal.identityId,
          identityName: principal.name,
          by: "itself",
        },
      }),
    );
    return c.body(null, 204);
  });
};
