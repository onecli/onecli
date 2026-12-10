import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import { roleAtLeast, roleOf } from "../../providers/access-check";
import { auditCutoff } from "../../providers/hooks/audit-retention";
import { listAuditRows } from "../../services/audit-read-service";
import type { AuditRow } from "../../services/audit-read-service";
import { pageArgs, pageQuerySchema, pageSchema, toPage } from "./cursor";
import { v2Route } from "./route";

/**
 * `/v2/audit`: the audit log of the caller's organization, newest first.
 * An admin or owner reads every row of the organization. Anyone else reads
 * only the rows of their own actions. No row of another organization, and
 * no row older than the organization keeps. A signed-in session only: a
 * key is refused.
 */

export const auditEntrySchema = z
  .object({
    id: z.string(),
    createdAt: z.string(),
    action: z.string(),
    resource: z.string(),
    status: z.string(),
    source: z.string(),
    actorKind: z.enum(["user", "system", "identity"]).openapi({
      description:
        "user: a person acted. system: the platform acted on its own, named by systemActor. identity: an identity acted, named by identity.",
    }),
    systemActor: z.string().nullable(),
    actor: z
      .object({ userId: z.string(), email: z.string() })
      .nullable()
      .openapi({
        description: "The person who acted. null unless actorKind is user.",
      }),
    identity: z
      .object({ id: z.string(), name: z.string() })
      .nullable()
      .openapi({
        description:
          "The identity that acted. null unless actorKind is identity.",
      }),
    vaultId: z.string().nullable(),
    metadata: z.unknown().openapi({
      description: "What the action was about: ids and names, never a value.",
    }),
  })
  .openapi("AuditEntry");

const isoDate = z.iso.datetime({ offset: true });

export const auditQuerySchema = pageQuerySchema.extend({
  action: z.string().min(1).max(64).optional(),
  resource: z.string().min(1).max(64).optional(),
  actor: z.string().min(1).max(128).optional().openapi({
    description: "Only the actions of this person (their user id).",
  }),
  since: isoDate
    .optional()
    .openapi({ description: "From this time, ISO 8601." }),
  until: isoDate.optional().openapi({ description: "To this time, ISO 8601." }),
});

// Metadata never holds a value by the rules of the writers. A field named
// like one is dropped anyway, at any depth, so an old or wrong row cannot
// put one on the wire.
const VALUE_NAMED =
  /^(value|values|token|tokens|secret|secrets|password|passwords|ciphertext|credential|credentials|encrypted.*)$/i;

export const withoutValues = (input: unknown): unknown => {
  if (Array.isArray(input)) return input.map(withoutValues);
  if (input === null || typeof input !== "object") return input;
  return Object.fromEntries(
    Object.entries(input)
      .filter(([key]) => !VALUE_NAMED.test(key))
      .map(([key, sub]) => [key, withoutValues(sub)]),
  );
};

/** The name shown for an identity whose row is gone with its owner. */
const REMOVED_IDENTITY_NAME = "Removed identity";

type Actor = Pick<
  z.infer<typeof auditEntrySchema>,
  "actorKind" | "systemActor" | "actor" | "identity"
>;

// Exactly one actor goes out. A person is named only on a person's row: a
// system row written before system rows named nobody still carries an
// owner who did not act.
const actorOf = (row: AuditRow): Actor => {
  const none = { systemActor: null, actor: null, identity: null };
  if (row.actorKind === "identity" && row.identityId) {
    return {
      ...none,
      actorKind: "identity",
      identity: {
        id: row.identityId,
        name: row.identityName ?? REMOVED_IDENTITY_NAME,
      },
    };
  }
  if (row.actorKind === "user" && row.userId && row.userEmail) {
    return {
      ...none,
      actorKind: "user",
      actor: { userId: row.userId, email: row.userEmail },
    };
  }
  return { ...none, actorKind: "system", systemActor: row.systemActor };
};

const toWire = (row: AuditRow): z.infer<typeof auditEntrySchema> => ({
  id: row.id,
  createdAt: row.createdAt.toISOString(),
  action: row.action,
  resource: row.resource,
  status: row.status,
  source: row.source,
  ...actorOf(row),
  vaultId: row.workspaceId,
  metadata: withoutValues(row.metadata),
});

export const listAuditRoute = v2Route({
  method: "get",
  path: "/audit",
  auth: "user",
  authOptions: { requireWorkspace: false, keys: false },
  summary: "Read the audit log",
  description:
    "What was done in this organization, newest first. An admin or owner reads every row; anyone else reads only their own actions. Rows older than the organization keeps never show. A signed-in session only.",
  request: { query: auditQuerySchema },
  responses: {
    200: {
      description: "One page of the log.",
      content: { "application/json": { schema: pageSchema(auditEntrySchema) } },
    },
  },
});

/** Mounts `/audit` on the `/v2` app. */
export const registerAuditRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listAuditRoute, async (c) => {
    const auth = c.get("auth");
    const query = c.req.valid("query");
    const [role, notBefore] = await Promise.all([
      roleOf(auth.userId, auth.organizationId),
      auditCutoff(auth.organizationId),
    ]);
    const seesAll = roleAtLeast(role, "admin");
    const scope = {
      list: "audit",
      organizationId: auth.organizationId,
      // The fence is in the cursor: a page read as a member never goes on
      // as an admin's, nor the other way.
      filters: {
        who: seesAll ? "*" : auth.userId,
        action: query.action,
        resource: query.resource,
        actor: query.actor,
        since: query.since,
        until: query.until,
      },
    };
    const rows = await listAuditRows(
      {
        organizationId: auth.organizationId,
        onlyUserId: seesAll ? undefined : auth.userId,
        notBefore,
      },
      {
        action: query.action,
        resource: query.resource,
        actor: query.actor,
        since: query.since ? new Date(query.since) : undefined,
        until: query.until ? new Date(query.until) : undefined,
      },
      pageArgs(query, scope),
    );
    const page = toPage(rows, query, scope);
    return c.json(
      { data: page.data.map(toWire), nextCursor: page.nextCursor },
      200,
    );
  });
};
