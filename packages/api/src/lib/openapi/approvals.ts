import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  GatewayUnavailableError,
  decideVaultApproval,
  listVaultApprovals,
} from "../../services/vault-approvals-service";
import { errorJson, errorResponse, idParams } from "./errors";
import { v2Route } from "./route";

/**
 * `/v2/approvals`: the requests the gateway holds for a person's answer,
 * on the vaults the caller can use, and the answer to one. The gateway is
 * the only store: both calls go through it.
 */

/** A vault is named in the query or the body. A key needs `approve`. */
const APPROVAL_AUTH = {
  requireWorkspace: false,
  permission: "approve",
} as const;

const vaultId = (description: string) =>
  z.string().min(1).max(64).openapi({ description });

export const approvalSchema = z
  .object({
    id: z.string(),
    vaultId: z.string(),
    sessionId: z.string().nullable(),
    sessionName: z.string().nullable(),
    app: z.string().nullable().openapi({
      description: "The app the request is for. null: not a known app.",
    }),
    serviceId: z.string().nullable().openapi({
      description:
        "The service an Always allow would change. Set only when the held call uses a tool of an app. null: the call is held by a key service's own level or by a rule, and always_allow is then refused.",
    }),
    tool: z.string().nullable().openapi({
      description:
        "The tool an Always allow would set to allow: the tool of that app the held call uses. Set with serviceId, and null with it.",
    }),
    request: z.object({
      method: z.string(),
      host: z.string(),
      path: z.string().openapi({
        description: "The path the agent asked for, as it sent it.",
      }),
      action: z.string().nullable().openapi({
        description: "One line for what the request does.",
      }),
      details: z
        .array(z.object({ label: z.string(), text: z.string() }))
        .openapi({
          description:
            "What the request would do, as rows to read before answering: for a change to records, a row per record with each value it sets. Never a header, and never the body as it was sent.",
        }),
    }),
    createdAt: z.string().nullable().openapi({ description: "ISO 8601." }),
    expiresAt: z.string().nullable().openapi({
      description: "ISO 8601. After this the request is refused unanswered.",
    }),
    status: z.literal("pending"),
  })
  .openapi("Approval");

export const approvalListSchema = z.object({
  data: z.array(approvalSchema),
  nextCursor: z.null().openapi({
    description: "Always null: the waiting requests come in one page.",
  }),
  truncated: z.boolean().openapi({
    description:
      "true: you can use more vaults than one call asks about, so some were left out. Name a vault with ?vault= to read it.",
  }),
});

export const approvalQuerySchema = z.object({
  vault: vaultId("Only requests waiting on this vault.").optional(),
  status: z.enum(["pending"]).default("pending").openapi({
    description:
      "Only pending. A request that was answered is in GET /v2/activity?result=approval.",
  }),
});

export const approvalDecisionBodySchema = z
  .object({
    decision: z.enum(["approve", "deny", "always_allow"]).openapi({
      description:
        "approve: let this request through. deny: refuse it. always_allow: let it through and stop asking for this tool on this service (admins and the owner only).",
    }),
    vault: vaultId("The vault the request waits on: its vaultId in the list."),
  })
  .openapi("ApprovalDecision");

export const approvalDecidedSchema = z
  .object({
    id: z.string(),
    vaultId: z.string(),
    status: z.enum(["approved", "denied"]),
  })
  .openapi("ApprovalDecided");

const UNAVAILABLE = errorJson("The gateway did not answer. Try again.");

export const listApprovalsRoute = v2Route({
  method: "get",
  path: "/approvals",
  auth: "user",
  authOptions: APPROVAL_AUTH,
  summary: "List waiting requests",
  description:
    "The requests waiting for an answer on the vaults you can use, newest first. With no ?vault=, at most 50 vaults are asked about, the most recently used first. Never a header value or a credential.",
  request: { query: approvalQuerySchema },
  responses: {
    200: {
      description: "The waiting requests.",
      content: { "application/json": { schema: approvalListSchema } },
    },
    403: errorJson("You cannot use the vault in ?vault=."),
    404: errorJson("No such vault in this organization."),
    503: UNAVAILABLE,
  },
});

export const decideApprovalRoute = v2Route({
  method: "patch",
  path: "/approvals/{id}",
  auth: "user",
  authOptions: APPROVAL_AUTH,
  summary: "Answer a waiting request",
  description:
    "Approves or denies one waiting request on a vault you can use. always_allow also changes the permission that held it.",
  request: {
    params: idParams("The request's id."),
    body: {
      required: true,
      content: {
        "application/json": { schema: approvalDecisionBodySchema },
      },
    },
  },
  responses: {
    200: {
      description: "The request was answered.",
      content: { "application/json": { schema: approvalDecidedSchema } },
    },
    403: errorJson(
      "You cannot use this vault, or you may not always allow a request.",
    ),
    404: errorJson(
      "No such vault, or no such request waiting on it: it never existed, waits on another vault, or was already answered or ran out.",
    ),
    409: errorJson(
      "The agent session that made the request is over (ended, run out, its key revoked, or its starter's account is gone), is paused (its starter is suspended or can no longer use the vault), or the request uses a tool of an app that was since taken out of the session. Nothing is released, whatever the decision. For a session that is over, or an app taken out, the held call was dropped. A paused session's held call cannot be answered: the gateway drops it within seconds, unless the session works again first. A request held by a key's own level names no service here, so a key taken out of the session is not seen by this call: it answers 200, and the gateway refuses the call at release with approval_no_longer_valid.",
    ),
    410: errorJson(
      "The request was answered, or ran out, while this call was on its way.",
    ),
    422: errorJson(
      "Not valid, or always_allow is not offered for this request: it has no single service, it reaches another person, or the permission changed since it was held. Approve it once instead.",
    ),
    503: UNAVAILABLE,
  },
});

export const registerApprovalRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(listApprovalsRoute, async (c) => {
    const query = c.req.valid("query");
    try {
      const { approvals, truncated } = await listVaultApprovals(
        c.get("auth"),
        query.vault,
      );
      return c.json({ data: approvals, nextCursor: null, truncated }, 200);
    } catch (err) {
      if (!(err instanceof GatewayUnavailableError)) throw err;
      return errorResponse(c, "unavailable", err.message);
    }
  });

  app.openapi(decideApprovalRoute, async (c) => {
    const { id } = c.req.valid("param");
    const body = c.req.valid("json");
    try {
      const decided = await decideVaultApproval(c.get("auth"), id, {
        vaultId: body.vault,
        decision: body.decision,
      });
      return c.json(decided, 200);
    } catch (err) {
      if (!(err instanceof GatewayUnavailableError)) throw err;
      return errorResponse(c, "unavailable", err.message);
    }
  });
};
