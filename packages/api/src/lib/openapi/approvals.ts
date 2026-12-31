import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { ApiEnv } from "../../types";
import {
  GatewayUnavailableError,
  decideVaultApproval,
  listVaultApprovals,
} from "../../services/vault-approvals-service";
import {
  COMMAND_MAX,
  PENDING_STATES,
  SEND_FAILURES,
} from "../../services/gateway-approvals";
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
    command: z.string().max(COMMAND_MAX).nullable().openapi({
      description:
        "The command line the request came from, when the agent ran it with onecli exec: text the agent wrote, to read before answering. Set: approve_command can answer this request. null: the request carries no command.",
    }),
    commandOnly: z.boolean().openapi({
      description:
        "true: OneCLI could not keep this call, and nothing waits for it. approve is refused (409) and always_allow is not offered (422): approve its command, or deny it. Always false when command is null.",
    }),
    commandReadsOnly: z.boolean().openapi({
      description:
        "true: this request only reads, so approving its command covers that command's reads only, and its first change asks again. false: approving its command covers every call of it to the same service, or the request has no command.",
    }),
    request: z.object({
      method: z.string(),
      host: z.string(),
      path: z.string().openapi({
        description:
          "The path the agent asked for, with its query. The value of a query parameter whose name marks a credential (a key, a token, a signature) reads `***`.",
      }),
      action: z.string().nullable().openapi({
        description: "One line for what the request does.",
      }),
      details: z
        .array(z.object({ label: z.string(), text: z.string() }))
        .openapi({
          description:
            "What the request would do, as rows to read before answering: for a change to records, a row per record with each value it sets. Never a header, and never the body as it was sent. A value whose name names a secret, and a credential inside a URL, read `***`.",
        }),
    }),
    createdAt: z.string().nullable().openapi({ description: "ISO 8601." }),
    expiresAt: z.string().nullable().openapi({
      description: "ISO 8601. After this the request is refused unanswered.",
    }),
    kept: z.boolean().openapi({
      description:
        "true: nothing waits on a connection. OneCLI kept the call and sends it itself when it is approved, unless commandOnly is true: then nothing of the call is kept and OneCLI will not send it. false: the agent's open connection waits for the answer, and the request ends with that connection.",
    }),
    state: z.enum(PENDING_STATES).openapi({
      description:
        "waiting: it can be approved or denied. sending: it was approved and is on its way to the service, so it can no longer be answered.",
    }),
    sendFailure: z.enum(SEND_FAILURES).nullable().openapi({
      description:
        "unreachable: the last approval could not reach the service. Nothing was sent, and approving again tries again. null: no approval of it failed.",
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
    decision: z
      .enum(["approve", "deny", "always_allow", "approve_command"])
      .openapi({
        description:
          "approve: let this request through. deny: refuse it. always_allow: let it through and stop asking for this tool on this service (admins and the owner only). Not offered for a request with commandOnly true: 422, and nothing is changed. approve_command: approve the whole command this request came from, for one run of it (whoever may approve). That run's calls to the same service go through without asking, for 15 minutes at most. Approved on a request that only reads (commandReadsOnly true), it covers reads only: the first change asks again. Another run, or another command, asks again.",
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
    "Approves or denies one waiting request on a vault you can use. always_allow also changes the permission that held it. approve_command approves one run of the command the request came from, for that agent session and service (reads only, when the answered request only reads: its commandReadsOnly is true). When nothing waits on a connection for the answered request (kept is true), nothing is sent: it ends as command_approved with the other such requests of the command that the approval covers, the agent runs the command again, and a request of the command that waits on its open connection stays waiting. When the answered request waits on its open connection (kept is false), it goes through with the other requests of that same run that wait on theirs, the requests OneCLI kept stay waiting, and the next run asks again. A request that was already answered, or is being sent, is 410: nothing is approved.",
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
      "The request has no command (its command is null), so approve_command decided nothing: approve it by itself. Or OneCLI could not keep the request (its commandOnly is true), so approve decided nothing: approve its command, or deny it. Or the agent session that made the request is over (ended, run out, its key revoked, or its starter's account is gone), is paused (its starter is suspended or can no longer use the vault), or the request uses a tool of an app that was since taken out of the session. Nothing is released, whatever the decision. For a session that is over, or an app taken out, the held call was dropped. A paused session's held call cannot be answered: the gateway drops it within seconds, unless the session works again first. A request held by a key's own level names no service here, so a key taken out of the session is not seen by this call: it answers 200, and the gateway refuses the call at release with approval_no_longer_valid.",
    ),
    410: errorJson(
      "The request was answered, or ran out, while this call was on its way. Also a request that is being sent (state sending).",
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
