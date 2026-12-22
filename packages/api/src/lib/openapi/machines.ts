import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  viaKeyOf,
  withAuditTx,
} from "../../services/audit-service";
import {
  createAuthKeyInTx,
  listAuthKeys,
  revokeAuthKeyInTx,
} from "../../services/auth-key-service";
import {
  MAX_AUTH_KEY_NAME_LENGTH,
  type AuthKeyView,
} from "../../services/auth-key-service";
import {
  IDENTITY_KINDS,
  MAX_IDENTITY_DESCRIPTION_LENGTH,
  MAX_IDENTITY_NAME_LENGTH,
  assertMayAddMachine,
  changeMachineInTx,
  changeableMachine,
  createMachineInTx,
  deleteMachineInTx,
  getMachine,
  getOwnIdentity,
  listVaultMachines,
  readableMachine,
} from "../../services/identity-service";
import type { MachineView } from "../../services/identity-service";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, errorResponse, idParams } from "./errors";
import { identityOf } from "./caller";
import { v2Route } from "./route";
import { VAULT_AUTH } from "./vaults";

/**
 * `/v2` machine identities and their auth keys. A machine identity belongs
 * to one vault, holds auth keys (`oc_auth_...`) and starts agent sessions
 * on that vault: a server, a CI job, a scheduled agent. A person's own
 * terminal is a device instead (`devices.ts`): it is made by `onecli login`
 * and never read here. A device's id on these routes is 404.
 *
 * A machine of another organization, and one the caller cannot reach, are
 * 404. The key's text is in the create answer only, and that call refuses
 * `Idempotency-Key`, so no copy is stored.
 *
 * `GET /v2/identity` is here too: an identity of either kind reads itself.
 */

export const machineSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    vaultId: z.string().openapi({ description: "The vault it belongs to." }),
    paused: z.boolean().openapi({
      description:
        "true: a person paused it. Its auth keys are refused and its agent sessions are paused, until it is turned on again.",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    lastUsedAt: z.string().nullable().openapi({
      description: "ISO 8601, to the minute. null: never used.",
    }),
    authKeyCount: z.number().int().openapi({
      description:
        "Its auth keys that still work: not revoked, and not stopped by their end or by 90 days unused.",
    }),
    liveSessionCount: z.number().int().openapi({
      description: "The agent sessions it started that are not over.",
    }),
    createdBy: z
      .object({
        person: z.string().nullable().openapi({
          description:
            "The name of who made it, or their email. null: the account is gone.",
        }),
        keyName: z.string().nullable().openapi({
          description:
            "The name of the API key that made it. null: a person made it in the dashboard.",
        }),
        left: z.boolean().openapi({
          description:
            "true: the person who made it is no longer an active member. The machine works on: it belongs to its vault, not to them.",
        }),
      })
      .openapi({ description: "Names only: never a key's id." }),
    canChange: z.boolean().openapi({
      description:
        "Whether you may rename, pause, turn on and delete it, and make and revoke its auth keys.",
    }),
  })
  .openapi("Machine");

export const authKeySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    expiresAt: z.string().nullable().openapi({
      description:
        "ISO 8601. null: no end. Such a key stops by itself after 90 days unused (lastUsedAt, else createdAt). Keys made before keys could go without an end keep theirs.",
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

/** Strict: a field it does not know is refused, never dropped unseen. */
export const createMachineBodySchema = z
  .object({ name: nameSchema, description: descriptionSchema.optional() })
  .strict()
  .openapi("CreateMachine");

export const updateMachineBodySchema = z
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
  .openapi("UpdateMachine");

export const createAuthKeyBodySchema = z
  .object({
    name: z.string().trim().min(1).max(MAX_AUTH_KEY_NAME_LENGTH),
  })
  .strict()
  .openapi("CreateAuthKey");

export const ownIdentitySchema = z
  .object({
    identity: z.object({
      id: z.string(),
      kind: z.enum(IDENTITY_KINDS).openapi({
        description:
          "machine: a machine identity, which belongs to one vault. device: a person's device, signed in by onecli login, which reaches what its person can use.",
      }),
      name: z.string(),
      vaultId: z.string().nullable().openapi({
        description: "A machine's vault. null for a device.",
      }),
    }),
    organization: z.object({
      id: z.string(),
      name: z.string(),
      slug: z.string().nullable(),
    }),
    key: z
      .object({
        id: z.string(),
        name: z.string(),
        expiresAt: z.string().nullable().openapi({
          description:
            "ISO 8601. null: a machine's key with no end, which stops after 90 days unused.",
        }),
      })
      .openapi({
        description:
          "The key this call was made with: a machine's auth key, or a device key.",
      }),
  })
  .openapi("OwnIdentity");

const authKeyParams = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({
      param: { name: "id", in: "path" },
      description: "The machine identity's id.",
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

const NO_MACHINE = "No such machine identity that you can reach.";
const MAY_NOT_CHANGE =
  "You can read this machine identity and may not change it.";

/** Field by field: nothing a view gains later goes out unseen. */
const toWire = (machine: MachineView): z.infer<typeof machineSchema> => ({
  id: machine.id,
  name: machine.name,
  description: machine.description,
  vaultId: machine.vaultId,
  paused: machine.paused,
  createdAt: machine.createdAt.toISOString(),
  lastUsedAt: machine.lastUsedAt?.toISOString() ?? null,
  authKeyCount: machine.authKeyCount,
  liveSessionCount: machine.liveSessionCount,
  createdBy: machine.createdBy,
  canChange: machine.canChange,
});

const authKeyToWire = (key: AuthKeyView): z.infer<typeof authKeySchema> => ({
  id: key.id,
  name: key.name,
  createdAt: key.createdAt.toISOString(),
  expiresAt: key.expiresAt?.toISOString() ?? null,
  lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
});

export const listVaultMachinesRoute = v2Route({
  method: "get",
  path: "/vaults/{id}/machines",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List a vault's machine identities",
  description:
    "The machine identities that belong to one vault, newest first. Never an auth key.",
  request: {
    params: idParams("The vault's id."),
    query: pageQuerySchema,
  },
  responses: {
    200: {
      description: "One page of machine identities.",
      content: { "application/json": { schema: pageSchema(machineSchema) } },
    },
    403: errorJson("You cannot use this vault."),
    404: errorJson("No such vault in this organization."),
  },
});

export const createMachineRoute = v2Route({
  method: "post",
  path: "/vaults/{id}/machines",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Make a machine identity for a vault",
  description:
    "Makes a machine identity that belongs to this vault and reaches it. It has no auth key yet: make one with POST /v2/machines/{id}/auth-keys. Only who manages the vault may.",
  request: {
    params: idParams("The vault's id."),
    body: {
      required: true,
      content: { "application/json": { schema: createMachineBodySchema } },
    },
  },
  responses: {
    201: {
      description: "The new machine identity.",
      content: { "application/json": { schema: machineSchema } },
    },
    403: errorJson("You can use this vault and may not manage it."),
    404: errorJson("No such vault in this organization."),
    409: errorJson(
      "The vault already has a machine identity with this name. The first detail's issue is name_taken.",
    ),
  },
});

export const getMachineRoute = v2Route({
  method: "get",
  path: "/machines/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Read a machine identity",
  description: "One machine identity, for whoever can use its vault.",
  request: { params: idParams("The machine identity's id.") },
  responses: {
    200: {
      description: "The machine identity.",
      content: { "application/json": { schema: machineSchema } },
    },
    404: errorJson(NO_MACHINE),
  },
});

export const updateMachineRoute = v2Route({
  method: "patch",
  path: "/machines/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Rename, describe, pause or turn on a machine identity",
  description:
    "For whoever manages its vault. Pausing refuses its auth keys and pauses its agent sessions at once. Turning it on brings back the same keys and the sessions that are not over.",
  request: {
    params: idParams("The machine identity's id."),
    body: {
      required: true,
      content: { "application/json": { schema: updateMachineBodySchema } },
    },
  },
  responses: {
    200: {
      description: "The machine identity, as it is now.",
      content: { "application/json": { schema: machineSchema } },
    },
    403: errorJson(MAY_NOT_CHANGE),
    404: errorJson(NO_MACHINE),
    409: errorJson(
      "Its vault already has a machine identity with this name. The first detail's issue is name_taken.",
    ),
  },
});

export const deleteMachineRoute = v2Route({
  method: "delete",
  path: "/machines/{id}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Delete a machine identity",
  description:
    "Deletes it for good. Its auth keys are revoked and the agent sessions it started are ended, at once. For whoever manages its vault.",
  request: { params: idParams("The machine identity's id.") },
  responses: {
    204: { description: "Deleted." },
    403: errorJson(MAY_NOT_CHANGE),
    404: errorJson(NO_MACHINE),
  },
});

export const listAuthKeysRoute = v2Route({
  method: "get",
  path: "/machines/{id}/auth-keys",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "List a machine identity's auth keys",
  description:
    "Its auth keys, newest first: the live ones and the ones that ran out. A revoked key is not listed. Never the key itself.",
  request: {
    params: idParams("The machine identity's id."),
    query: pageQuerySchema,
  },
  responses: {
    200: {
      description: "One page of auth keys.",
      content: { "application/json": { schema: pageSchema(authKeySchema) } },
    },
    404: errorJson(NO_MACHINE),
  },
});

export const createAuthKeyRoute = v2Route({
  method: "post",
  path: "/machines/{id}/auth-keys",
  auth: "user",
  authOptions: VAULT_AUTH,
  idempotency: "refuse",
  summary: "Make an auth key for a machine identity",
  description:
    "Makes an auth key and returns it once. For whoever manages the machine's vault. A machine may hold several live auth keys. A key has no end: it works while the machine uses it, and stops by itself after 90 days unused.",
  request: {
    params: idParams("The machine identity's id."),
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
    403: errorJson(MAY_NOT_CHANGE),
    404: errorJson(NO_MACHINE),
    409: errorJson(
      "The machine identity already has a live auth key with this name. The first detail's issue is name_taken.",
    ),
    503: errorJson(
      "This server cannot make keys: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
    ),
  },
});

export const deleteAuthKeyRoute = v2Route({
  method: "delete",
  path: "/machines/{id}/auth-keys/{keyId}",
  auth: "user",
  authOptions: VAULT_AUTH,
  summary: "Revoke an auth key",
  description:
    "Turns one auth key off for good. It stops at once. The agent sessions it started keep running, unless endSessions=true. For whoever manages the machine's vault.",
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
    403: errorJson(MAY_NOT_CHANGE),
    404: errorJson(
      "No such machine identity that you can reach, or no such key.",
    ),
  },
});

export const getOwnIdentityRoute = v2Route({
  method: "get",
  path: "/identity",
  auth: "identity",
  summary: "Read the identity you call as",
  description:
    "For a machine's auth key or a device key: the identity it belongs to (a machine or a device), its organization, and the key that called. The vaults it reaches are listed by GET /v2/vaults.",
  responses: {
    200: {
      description: "The identity, its organization and the calling key.",
      content: { "application/json": { schema: ownIdentitySchema } },
    },
  },
});

/** Mounts the machine identity and auth key routes on the `/v2` app. */
export const registerMachineRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listVaultMachinesRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const scope = {
      list: "vault-machines",
      organizationId: auth.organizationId,
      filters: { vault: id },
    };
    const rows = await listVaultMachines(auth, id, pageArgs(query, scope));
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(createMachineRoute, async (c) => {
    const auth = c.get("auth");
    const { id: vaultId } = c.req.valid("param");
    const body = c.req.valid("json");
    await assertMayAddMachine(auth, vaultId);
    const made = await withAuditTx(
      (tx) =>
        createMachineInTx(tx, {
          organizationId: auth.organizationId,
          vaultId,
          name: body.name,
          description: body.description ?? null,
          createdByUserId: auth.userId,
          createdByKeyId: auth.keyId ?? null,
        }),
      (machine) => ({
        organizationId: auth.organizationId,
        workspaceId: vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.IDENTITY,
        source: AUDIT_SOURCE.API,
        metadata: {
          identityId: machine.id,
          name: machine.name,
          vaultId,
          ...viaKeyOf(auth),
        },
      }),
    );
    return c.json(toWire(await getMachine(auth, made.id)), 201);
  });

  app.openapi(getMachineRoute, async (c) => {
    const { id } = c.req.valid("param");
    return c.json(toWire(await getMachine(c.get("auth"), id)), 200);
  });

  app.openapi(updateMachineRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    const machine = await changeableMachine(auth, id);
    await withAuditTx(
      (tx) => changeMachineInTx(tx, machine, body, new Date()),
      (changed) => ({
        organizationId: auth.organizationId,
        workspaceId: machine.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.IDENTITY,
        source: AUDIT_SOURCE.API,
        metadata: {
          identityId: changed.id,
          name: changed.name,
          ...(changed.name !== changed.previousName
            ? { previousName: changed.previousName }
            : {}),
          ...(changed.paused !== changed.wasPaused
            ? { paused: changed.paused }
            : {}),
          ...viaKeyOf(auth),
        },
      }),
    );
    return c.json(toWire(await getMachine(auth, id)), 200);
  });

  app.openapi(deleteMachineRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const machine = await changeableMachine(auth, id);
    await withAuditTx(
      (tx) => deleteMachineInTx(tx, machine, new Date()),
      (gone) => ({
        organizationId: auth.organizationId,
        workspaceId: machine.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.IDENTITY,
        source: AUDIT_SOURCE.API,
        metadata: {
          identityId: gone.identity.id,
          name: gone.identity.name,
          revokedAuthKeys: gone.revokedAuthKeyCount,
          endedSessions: gone.endedSessionCount,
          ...viaKeyOf(auth),
        },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(listAuthKeysRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const query = c.req.valid("query");
    const machine = await readableMachine(auth, id);
    const scope = {
      list: "auth-keys",
      organizationId: auth.organizationId,
      filters: { identity: machine.id },
    };
    const rows = await listAuthKeys(machine, pageArgs(query, scope));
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
    const machine = await changeableMachine(auth, id);
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    // Fail closed: the key and its audit row commit together.
    const { key, token } = await withAuditTx(
      (tx) =>
        createAuthKeyInTx(tx, {
          machine,
          name: body.name,
          expiresAt: null,
          createdByUserId: auth.userId,
          createdByKeyId: auth.keyId ?? null,
        }),
      (made) => ({
        organizationId: auth.organizationId,
        workspaceId: machine.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.AUTH_KEY,
        source: AUDIT_SOURCE.API,
        // Ids and names only: never the key.
        metadata: {
          authKeyId: made.key.id,
          name: made.key.name,
          identityId: machine.id,
          identityName: machine.name,
          ...viaKeyOf(auth),
        },
      }),
    );
    return c.json({ ...authKeyToWire(key), key: token }, 201);
  });

  app.openapi(deleteAuthKeyRoute, async (c) => {
    const auth = c.get("auth");
    const { id, keyId } = c.req.valid("param");
    const endSessions = c.req.valid("query").endSessions === "true";
    const machine = await changeableMachine(auth, id);
    await withAuditTx(
      (tx) =>
        revokeAuthKeyInTx(tx, machine, keyId, { endSessions }, new Date()),
      (key) => ({
        organizationId: auth.organizationId,
        workspaceId: machine.vaultId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.AUTH_KEY,
        source: AUDIT_SOURCE.API,
        metadata: {
          authKeyId: key.id,
          name: key.name,
          identityId: machine.id,
          identityName: machine.name,
          endedSessions: key.endedSessionCount,
          ...viaKeyOf(auth),
        },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(getOwnIdentityRoute, async (c) => {
    const { identity, organization, key } = await getOwnIdentity(identityOf(c));
    return c.json(
      {
        identity,
        organization,
        key: {
          id: key.id,
          name: key.name,
          expiresAt: key.expiresAt?.toISOString() ?? null,
        },
      },
      200,
    );
  });
};
