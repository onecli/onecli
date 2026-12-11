import type { ErrorHandler } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ServiceError, type ServiceErrorCode } from "../services/errors";
import { logger } from "../lib/logger";
import { BUSY_MESSAGE, isTransactionTimeout } from "../lib/transaction-timeout";

const STATUS_MAP = {
  NOT_FOUND: 404,
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  UNPROCESSABLE: 422,
  CONFLICT: 409,
  FORBIDDEN: 403,
  GONE: 410,
  RATE_LIMITED: 429,
  UNAVAILABLE: 503,
} as const satisfies Record<ServiceErrorCode, ContentfulStatusCode>;

const ERROR_TYPE_MAP: Record<ServiceErrorCode, string> = {
  NOT_FOUND: "not_found_error",
  BAD_REQUEST: "invalid_request_error",
  UNAUTHENTICATED: "authentication_error",
  UNPROCESSABLE: "validation_error",
  CONFLICT: "invalid_request_error",
  FORBIDDEN: "authentication_error",
  GONE: "invalid_request_error",
  RATE_LIMITED: "rate_limit_error",
  UNAVAILABLE: "api_error",
};

const DOCS_URL = "https://onecli.sh/docs/api-reference";

export const apiError = (
  message: string,
  type: string = "invalid_request_error",
) => ({
  error: { message, type },
});

export const errorHandler: ErrorHandler = (err, c) => {
  if (err instanceof ServiceError) {
    return c.json(
      {
        error: {
          message: err.message,
          type: ERROR_TYPE_MAP[err.code] ?? "api_error",
        },
      },
      STATUS_MAP[err.code] ?? (500 as const),
    );
  }
  logger.error({ err }, "unhandled api error");
  // A write that waited too long for another write changed nothing: the
  // caller may send it again. The log line above keeps the real error.
  if (isTransactionTimeout(err)) {
    return c.json({ error: { message: BUSY_MESSAGE, type: "api_error" } }, 503);
  }
  return c.json(
    {
      error: {
        message: "An unexpected error occurred.",
        type: "api_error",
      },
    },
    500,
  );
};

export const notFoundHandler = (c: Parameters<ErrorHandler>[1]) => {
  const method = c.req.method;
  const path = new URL(c.req.url).pathname;
  return c.json(
    {
      error: {
        message: `Unrecognized request URL (${method}: ${path}). Please see ${DOCS_URL} for available endpoints.`,
        type: "invalid_request_error",
      },
    },
    404,
  );
};
