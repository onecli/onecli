import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { KEY_PERMISSIONS } from "../../providers/types";
import { getSessionFreshness } from "../../providers/session-freshness";
import { requireRecentSignIn } from "../recent-sign-in";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  recordAuditEvent,
  withAuditTx,
} from "../../services/audit-service";
import {
  MAX_KEY_EXPIRY_DAYS,
  createManagingKey,
  getManagingKey,
  keyExpiry,
  listManagingKeys,
  revokeManagingKey,
} from "../../services/managing-key-service";
import type { ManagingKeyView } from "../../services/managing-key-service";
import {
  canHashCredentials,
  CREDENTIAL_PEPPER_MISSING_MESSAGE,
} from "../credentials";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { errorJson, errorResponse } from "./errors";
import { v2Route } from "./route";

/**
 * `/v2/keys`: a person's own managing keys in one organization. Every
 * answer is the caller's own keys only. The token is in the create answer
 * only, and that call refuses `Idempotency-Key`, so no copy is stored.
 */

const KEY_AUTH = { requireWorkspace: false } as const;

const permissionSchema = z.enum(KEY_PERMISSIONS).openapi({
  description:
    "manage: every call that takes a key, except listing and answering approvals. approve: listing and answering approvals only. A call that takes a signed-in session only refuses every key.",
});

export const keySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    permissions: z.array(permissionSchema),
    createdVia: z.enum(["dashboard", "api", "cli_login", "migrated"]),
    agentKind: z.string().nullable().openapi({
      description:
        "For a key `onecli login` made: which agent signed in (claude, codex, ...), as the CLI said. A label only. null: unknown.",
      example: "claude",
    }),
    createdAt: z.string().openapi({ description: "ISO 8601." }),
    expiresAt: z
      .string()
      .nullable()
      .openapi({ description: "ISO 8601. null: no expiry." }),
    lastUsedAt: z.string().nullable().openapi({
      description: "ISO 8601, to the minute. null: never used.",
    }),
  })
  .openapi("Key");

export const createdKeySchema = keySchema
  .extend({
    key: z.string().openapi({
      description:
        "The key itself (oc_key_...). Shown here once. Store it now: it cannot be read again.",
      example: "oc_key_exampleexampl_example",
    }),
  })
  .openapi("CreatedKey");

export const createKeyBodySchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    permissions: z
      .array(permissionSchema)
      .min(1)
      .default(["manage"])
      .openapi({ description: "Default: manage only." }),
    expiresInDays: z
      .number()
      .int()
      .min(1)
      .max(MAX_KEY_EXPIRY_DAYS)
      .nullable()
      .optional()
      .openapi({
        description: "1 to 365. Unset: 90 days. null: no expiry.",
      }),
  })
  .openapi("CreateKey");

export const confirmBodySchema = z
  .object({ password: z.string().min(1).max(1024) })
  .openapi("ConfirmIdentity");

const keyIdParams = z.object({
  id: z
    .string()
    .min(1)
    .max(64)
    .openapi({ param: { name: "id", in: "path" } }),
});

const toWire = (key: ManagingKeyView): z.infer<typeof keySchema> => ({
  id: key.id,
  name: key.name,
  permissions: key.permissions.filter(
    (p): p is (typeof KEY_PERMISSIONS)[number] =>
      p === "manage" || p === "approve",
  ),
  createdVia:
    key.createdVia === "api" ||
    key.createdVia === "cli_login" ||
    key.createdVia === "migrated"
      ? key.createdVia
      : "dashboard",
  agentKind: key.agentKind,
  createdAt: key.createdAt.toISOString(),
  expiresAt: key.expiresAt?.toISOString() ?? null,
  lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
});

export const listKeysRoute = v2Route({
  method: "get",
  path: "/keys",
  auth: "user",
  authOptions: KEY_AUTH,
  summary: "List your keys",
  description:
    "Your own live managing keys in this organization, newest first. Never the key itself.",
  request: { query: pageQuerySchema },
  responses: {
    200: {
      description: "One page of keys.",
      content: { "application/json": { schema: pageSchema(keySchema) } },
    },
  },
});

export const createKeyRoute = v2Route({
  method: "post",
  path: "/keys",
  auth: "user",
  authOptions: { ...KEY_AUTH, keys: false },
  idempotency: "refuse",
  summary: "Make a key",
  description:
    "Makes a managing key and returns it once. Needs a signed-in session that confirmed it's you in the last 10 minutes (403 with reauthentication_required otherwise). A key can never make a key.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: createKeyBodySchema } },
    },
  },
  responses: {
    201: {
      description: "The new key, with the key itself shown once.",
      content: { "application/json": { schema: createdKeySchema } },
    },
    409: errorJson("You already have a live key with this name."),
    503: errorJson(
      "This server cannot make keys: its CREDENTIAL_PEPPER_SECRET setting is missing or too short.",
    ),
  },
});

export const getKeyRoute = v2Route({
  method: "get",
  path: "/keys/{id}",
  auth: "user",
  authOptions: KEY_AUTH,
  summary: "Read one of your keys",
  description: "One of your own live keys. Never the key itself.",
  request: { params: keyIdParams },
  responses: {
    200: {
      description: "The key.",
      content: { "application/json": { schema: keySchema } },
    },
    404: errorJson("No such key of yours."),
  },
});

export const deleteKeyRoute = v2Route({
  method: "delete",
  path: "/keys/{id}",
  auth: "user",
  authOptions: KEY_AUTH,
  summary: "Revoke one of your keys",
  description: "Turns one of your own keys off for good. It stops at once.",
  request: { params: keyIdParams },
  responses: {
    204: { description: "Revoked." },
    404: errorJson("No such key of yours."),
  },
});

export const confirmIdentityRoute = v2Route({
  method: "post",
  path: "/session/confirmation",
  auth: "user",
  authOptions: { ...KEY_AUTH, keys: false },
  idempotency: "refuse",
  summary: "Confirm it's you",
  description:
    "Checks your password again. For 10 minutes after, this session may make a key or approve a sign-up. Where the sign-in has no password here, sign in again instead.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: confirmBodySchema } },
    },
  },
  responses: {
    204: { description: "Confirmed." },
    429: errorJson("Too many wrong passwords. Wait and try again."),
  },
});

const SESSION_ONLY_DETAIL = {
  field: "",
  issue: "session_required",
  message: "Only a signed-in session can make a key.",
};

const REAUTH_DETAIL = {
  field: "",
  issue: "reauthentication_required",
  message: "Confirm it's you, then try again.",
};

/** Mounts the key routes on the `/v2` app. */
export const registerKeyRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listKeysRoute, async (c) => {
    const auth = c.get("auth");
    const query = c.req.valid("query");
    const scope = { list: "keys", organizationId: auth.organizationId };
    const rows = await listManagingKeys(
      auth.organizationId,
      auth.userId,
      pageArgs(query, scope),
    );
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });

  app.openapi(createKeyRoute, async (c) => {
    const fresh = await requireRecentSignIn(c.get("auth"), c.req.raw);
    if (!fresh.ok) {
      return errorResponse(
        c,
        "forbidden",
        fresh.reason === "key"
          ? SESSION_ONLY_DETAIL.message
          : "Confirm it's you to make a key.",
        [fresh.reason === "key" ? SESSION_ONLY_DETAIL : REAUTH_DETAIL],
      );
    }
    const auth = c.get("auth");
    const body = c.req.valid("json");
    if (!canHashCredentials()) {
      return errorResponse(c, "unavailable", CREDENTIAL_PEPPER_MISSING_MESSAGE);
    }
    // Fail closed: the key and its audit row commit together.
    const { key, token } = await withAuditTx(
      (tx) =>
        createManagingKey(
          {
            organizationId: auth.organizationId,
            userId: auth.userId,
            name: body.name,
            permissions: body.permissions,
            expiresAt: keyExpiry(body.expiresInDays),
            createdVia: "dashboard",
          },
          tx,
        ),
      (made) => ({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.CREATE,
        service: AUDIT_SERVICES.API_KEY,
        source: AUDIT_SOURCE.API,
        metadata: {
          keyId: made.key.id,
          name: made.key.name,
          permissions: made.key.permissions,
          expiresAt: made.key.expiresAt?.toISOString() ?? null,
        },
      }),
    );
    return c.json({ ...toWire(key), key: token }, 201);
  });

  app.openapi(getKeyRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    const key = await getManagingKey(auth.organizationId, auth.userId, id);
    return c.json(toWire(key), 200);
  });

  app.openapi(deleteKeyRoute, async (c) => {
    const auth = c.get("auth");
    const { id } = c.req.valid("param");
    await withAuditTx(
      (tx) => revokeManagingKey(auth.organizationId, auth.userId, id, tx),
      (key) => ({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.DELETE,
        service: AUDIT_SERVICES.API_KEY,
        source: AUDIT_SOURCE.API,
        metadata: {
          keyId: key.id,
          name: key.name,
          viaKeyId: auth.keyId ?? null,
        },
      }),
    );
    return c.body(null, 204);
  });

  app.openapi(confirmIdentityRoute, async (c) => {
    const auth = c.get("auth");
    const { password } = c.req.valid("json");
    const result = await getSessionFreshness().confirm(c.req.raw, password);
    if (result === "confirmed") {
      await recordAuditEvent({
        organizationId: auth.organizationId,
        userId: auth.userId,
        userEmail: auth.userEmail,
        action: AUDIT_ACTIONS.VERIFY,
        service: AUDIT_SERVICES.AUTH,
        source: AUDIT_SOURCE.API,
        metadata: { check: "confirm_identity" },
      });
      return c.body(null, 204);
    }
    if (result === "too_many_attempts") {
      return errorResponse(
        c,
        "rate_limited",
        "Too many wrong passwords. Wait and try again.",
      );
    }
    if (result === "wrong_password") {
      return errorResponse(c, "forbidden", "That password is not right.", [
        { field: "password", issue: "wrong_password", message: "Try again." },
      ]);
    }
    return errorResponse(c, "forbidden", "Sign in again to confirm it's you.", [
      REAUTH_DETAIL,
    ]);
  });
};
