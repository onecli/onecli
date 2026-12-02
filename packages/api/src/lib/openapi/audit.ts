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

const serviceRow = (row: AuditRow): boolean => row.actorKind !== "user";

export const auditEntrySchema = z
  .object({
    id: z.string(),
    createdAt: z.string(),
    action: z.string(),
    service: z.string(),
    status: z.string(),
    source: z.string(),
    actorKind: z.enum(["user", "service"]).openapi({
      description:
        "user: a person acted. service: the platform acted on its own, named by serviceActor.",
    }),
    serviceActor: z.string().nullable(),
    actor: z
      .object({ userId: z.string(), email: z.string() })
      .nullable()
      .openapi({ description: "The person who acted. null on a service row." }),
    vaultId: z.string().nullable(),
    metadata: z.unknown().openapi({
      description: "What the action was about: ids and names, never a value.",
    }),
  })
  .openapi("AuditEntry");

const isoDate = z.iso.datetime({ offset: true });

export const auditQuerySchema = pageQuerySchema.extend({
  action: z.string().min(1).max(64).optional(),
  service: z.string().min(1).max(64).optional(),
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

// A service row's user columns only anchor a foreign key: the person they
// name did not act, so neither the id nor the email goes out.
const toWire = (row: AuditRow): z.infer<typeof auditEntrySchema> => ({
  id: row.id,
  createdAt: row.createdAt.toISOString(),
  action: row.action,
  service: row.service,
  status: row.status,
  source: row.source,
  actorKind: serviceRow(row) ? "service" : "user",
  serviceActor: serviceRow(row) ? row.serviceActor : null,
  actor: serviceRow(row) ? null : { userId: row.userId, email: row.userEmail },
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
        service: query.service,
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
        service: query.service,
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
