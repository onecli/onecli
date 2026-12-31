import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { ZodError } from "zod";
import type { ServiceErrorCode } from "../../services/errors";
import { authMdUrl } from "../agent-auth-discovery";

/**
 * The one error shape of `/v2`. Every code has exactly one status. Add a new
 * code here: it then appears in the OpenAPI file as part of the enum.
 */
export const ERROR_STATUS = {
  bad_request: 400,
  validation_failed: 422,
  unauthenticated: 401,
  // An agent session's own token, its id and secret right, that does not
  // work: over for good, or paused until its starter can use the vault.
  session_over: 401,
  session_paused: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  gone: 410,
  idempotency_conflict: 422,
  precondition_required: 428,
  rate_limited: 429,
  internal: 500,
  unavailable: 503,
} as const satisfies Record<string, ContentfulStatusCode>;

export type ErrorCode = keyof typeof ERROR_STATUS;

const ERROR_CODE_LIST = [
  "bad_request",
  "validation_failed",
  "unauthenticated",
  "session_over",
  "session_paused",
  "forbidden",
  "not_found",
  "conflict",
  "gone",
  "idempotency_conflict",
  "precondition_required",
  "rate_limited",
  "internal",
  "unavailable",
] as const satisfies readonly ErrorCode[];

/** Every code, in the order above (checked against ERROR_STATUS in tests). */
export const ERROR_CODES: readonly ErrorCode[] = ERROR_CODE_LIST;

/** How the services' own codes read on `/v2`, so services stay as they are. */
export const SERVICE_ERROR_CODES = {
  NOT_FOUND: "not_found",
  BAD_REQUEST: "bad_request",
  UNAUTHENTICATED: "unauthenticated",
  UNPROCESSABLE: "validation_failed",
  CONFLICT: "conflict",
  FORBIDDEN: "forbidden",
  GONE: "gone",
  RATE_LIMITED: "rate_limited",
  UNAVAILABLE: "unavailable",
} as const satisfies Record<ServiceErrorCode, ErrorCode>;

export const errorDetailSchema = z
  .object({
    field: z.string().openapi({ description: "Where the problem is." }),
    issue: z.string().openapi({ description: "What kind of problem." }),
    message: z.string().openapi({ description: "The problem in words." }),
  })
  .openapi("ErrorDetail");

export type ErrorDetail = z.infer<typeof errorDetailSchema>;

export const errorBodySchema = z
  .object({
    error: z.object({
      code: z.enum(ERROR_CODE_LIST),
      message: z.string(),
      details: z.array(errorDetailSchema),
      requestId: z.string().nullable().openapi({
        description: "The X-Request-Id of this call, to quote when asking.",
      }),
      docUrl: z.string().optional().openapi({
        description:
          "A page that says what to do next. On a 401, and on a call that is gone: how an agent gets an agent session. On a path the API does not know: the index of the docs.",
      }),
    }),
  })
  .openapi("Error");

export type ErrorBody = z.infer<typeof errorBodySchema>;

/** An error answer in a route's `responses`, in the one error shape. */
export const errorJson = (description: string) => ({
  description,
  content: { "application/json": { schema: errorBodySchema } },
});

/** What a write that adds an approval says of plans, in every such body. */
export const APPROVAL_PLAN_NOTE =
  "Where the deployment has plans, a new approval needs one that has approvals. Without it the write is refused, 403 with a detail whose issue is plan_required, and nothing is saved. An approval already set stays, and can be sent back as it is.";

/** The `{id}` path parameter every `/v2` route names its resource by. */
export const idParams = (description: string) =>
  z.object({
    id: z
      .string()
      .min(1)
      .max(64)
      .openapi({ param: { name: "id", in: "path" }, description }),
  });

/** The id the request logger put on this response, when there is one. */
export const requestIdOf = (c: Context): string | null =>
  c.res.headers.get("X-Request-Id");

/** The index of the docs, for a caller that asked for what is not here. */
export const DOCS_INDEX = "https://onecli.sh/docs/llms.txt";

/** The page an error code points to, when it has one. */
const docUrlOf = (code: ErrorCode): string | null =>
  code === "unauthenticated" ? authMdUrl() : null;

export const errorBody = (
  c: Context,
  code: ErrorCode,
  message: string,
  details: ErrorDetail[] = [],
  docUrl: string | null = docUrlOf(code),
): ErrorBody => ({
  error: {
    code,
    message,
    details,
    requestId: requestIdOf(c),
    ...(docUrl === null ? {} : { docUrl }),
  },
});

/** Answer `/v2`'s error shape with the code's own status. */
export const errorResponse = (
  c: Context,
  code: ErrorCode,
  message: string,
  details: ErrorDetail[] = [],
) => c.json(errorBody(c, code, message, details), ERROR_STATUS[code]);

/**
 * One detail per zod issue, the path joined by dots. A refinement names its
 * own issue with `params: { issue }`, so a client can tell its refusals
 * apart; any other issue is named by its zod code.
 */
export const zodDetails = (error: ZodError): ErrorDetail[] =>
  error.issues.map((issue) => ({
    field: issue.path.map(String).join("."),
    issue:
      issue.code === "custom" && typeof issue.params?.issue === "string"
        ? issue.params.issue
        : issue.code,
    message: issue.message,
  }));
