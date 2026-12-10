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
  // The four answers of an agent session request's poll that is not done yet or never will
  // be, with the names and the status RFC 8628 gives them.
  authorization_pending: 400,
  slow_down: 400,
  access_denied: 400,
  expired_token: 400,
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
  "authorization_pending",
  "slow_down",
  "access_denied",
  "expired_token",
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
          "A page that says what to do next. On a 401: how an agent gets an agent session.",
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

/** The page an error code points to, when it has one. */
const docUrlOf = (code: ErrorCode): string | null =>
  code === "unauthenticated" ? authMdUrl() : null;

export const errorBody = (
  c: Context,
  code: ErrorCode,
  message: string,
  details: ErrorDetail[] = [],
): ErrorBody => {
  const docUrl = docUrlOf(code);
  return {
    error: {
      code,
      message,
      details,
      requestId: requestIdOf(c),
      ...(docUrl === null ? {} : { docUrl }),
    },
  };
};

/** Answer `/v2`'s error shape with the code's own status. */
export const errorResponse = (
  c: Context,
  code: ErrorCode,
  message: string,
  details: ErrorDetail[] = [],
) => c.json(errorBody(c, code, message, details), ERROR_STATUS[code]);

/** One detail per zod issue, the path joined by dots. */
export const zodDetails = (error: ZodError): ErrorDetail[] =>
  error.issues.map((issue) => ({
    field: issue.path.map(String).join("."),
    issue: issue.code,
    message: issue.message,
  }));
