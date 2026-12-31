import type { ErrorBody } from "@onecli/api/lib/openapi/errors";
import { apiFetch } from "@/lib/api-fetch";

/**
 * The `/v2` client. `client.ts` stays for `/v1`. Every refusal reads the
 * one `/v2` error shape, `{ error: { code, message, details, requestId } }`,
 * and throws a `V2ApiError` carrying all of it. The type import keeps the
 * server's zod schema out of the browser bundle.
 */

type V2Error = ErrorBody["error"];

export class V2ApiError extends Error {
  readonly status: number;
  /** The `/v2` error code, or `null` when the body was not the `/v2` shape. */
  readonly code: V2Error["code"] | null;
  readonly details: V2Error["details"];
  /** The call's X-Request-Id, to quote when asking for help. */
  readonly requestId: string | null;
  /** The refusal's `Retry-After`, in seconds, when it sent one. */
  readonly retryAfterSeconds: number | null;

  constructor(init: {
    status: number;
    code: V2Error["code"] | null;
    message: string;
    details: V2Error["details"];
    requestId: string | null;
    retryAfterSeconds?: number | null;
  }) {
    super(init.message);
    this.name = "V2ApiError";
    this.status = init.status;
    this.code = init.code;
    this.details = init.details;
    this.requestId = init.requestId;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
  }
}

/** What to show for a refused call: the API's own words when it sent any. */
export const refusalText = (error: unknown): string =>
  error instanceof V2ApiError && error.code !== null
    ? error.message
    : "Something went wrong. Try again.";

/** One page of a `/v2` list. */
export interface V2Page<T> {
  data: T[];
  nextCursor: string | null;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

type V2Detail = V2Error["details"][number];

const isDetail = (value: unknown): value is V2Detail =>
  isRecord(value) &&
  typeof value.field === "string" &&
  typeof value.issue === "string" &&
  typeof value.message === "string";

/**
 * Reads a refused response into a `V2ApiError`. A body that is not JSON, or
 * not the `/v2` shape (a proxy or an edge answered), still yields the
 * status, with a fixed message and the response's own request id.
 */
export const v2Refusal = async (res: Response): Promise<V2ApiError> => {
  const body: unknown = await res.json().catch(() => null);
  const headerId = res.headers.get("X-Request-Id");
  const wait = Number(res.headers.get("Retry-After"));
  const retryAfterSeconds = Number.isFinite(wait) && wait > 0 ? wait : null;
  const error = isRecord(body) ? body.error : undefined;
  if (
    isRecord(error) &&
    typeof error.code === "string" &&
    typeof error.message === "string"
  ) {
    return new V2ApiError({
      status: res.status,
      // The server only sends codes from its own list; the type follows it.
      code: error.code as V2Error["code"],
      message: error.message,
      details: Array.isArray(error.details)
        ? error.details.filter(isDetail)
        : [],
      requestId:
        typeof error.requestId === "string" ? error.requestId : headerId,
      retryAfterSeconds,
    });
  }
  return new V2ApiError({
    status: res.status,
    code: null,
    message: `Request failed: ${res.status}`,
    details: [],
    requestId: headerId,
    retryAfterSeconds,
  });
};

const v2Path = (path: string) => `/v2${path.startsWith("/") ? "" : "/"}${path}`;

const send = async (
  method: string,
  path: string,
  body: unknown,
  init?: RequestInit,
): Promise<Response> => {
  const res = await apiFetch(v2Path(path), {
    method,
    ...(body !== undefined && { body: JSON.stringify(body) }),
    ...init,
  });
  if (!res.ok) throw await v2Refusal(res);
  return res;
};

/** Parses a JSON answer, or `undefined` for a 204. */
const read = async <T>(res: Response): Promise<T> =>
  res.status === 204 ? (undefined as T) : ((await res.json()) as T);

export const v2Get = async <T>(path: string, init?: RequestInit): Promise<T> =>
  read<T>(await send("GET", path, undefined, init));

/** One page of a list. `cursor` is the previous page's `nextCursor`. */
export const v2Page = async <T>(
  path: string,
  params: Record<string, string | undefined> = {},
  init?: RequestInit,
): Promise<V2Page<T>> => {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") query.set(key, value);
  }
  const qs = query.toString();
  return v2Get<V2Page<T>>(qs ? `${path}?${qs}` : path, init);
};

export interface V2PostOptions extends RequestInit {
  /** Sent as `Idempotency-Key`, so a retried create does it once. */
  idempotencyKey?: string;
}

export const v2Post = async <T>(
  path: string,
  body?: unknown,
  options: V2PostOptions = {},
): Promise<T> => {
  const { idempotencyKey, headers, ...init } = options;
  return read<T>(
    await send("POST", path, body, {
      ...init,
      headers: {
        ...(headers as Record<string, string> | undefined),
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
    }),
  );
};

export const v2Patch = async <T>(
  path: string,
  body: unknown,
  init?: RequestInit,
): Promise<T> => read<T>(await send("PATCH", path, body, init));

export const v2Put = async <T>(
  path: string,
  body: unknown,
  init?: RequestInit,
): Promise<T> => read<T>(await send("PUT", path, body, init));

export const v2Delete = async (
  path: string,
  init?: RequestInit,
): Promise<void> => {
  await send("DELETE", path, undefined, init);
};
