import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { ServiceError } from "../services/errors";

/**
 * The most bytes the server reads of one request body, on every route.
 *
 * Why it exists: a JSON body is read whole into memory before its schema
 * checks a single field, so a field's own length limit does not bound what
 * is read. This does. A route that takes less keeps its own smaller cap and
 * its own message (an agent image is 1 MB, read with
 * `readCappedBinaryBody`).
 */
export const MAX_REQUEST_BODY_BYTES = 10 * 1024 * 1024;

/** What a caller is told. It names the limit and nothing of what was sent. */
export const REQUEST_BODY_TOO_LARGE = `The request body is too large. The limit is ${MAX_REQUEST_BODY_BYTES / (1024 * 1024)} MB.`;

/**
 * Refuses a request body over the limit with 413, in the usual error shape.
 *
 * A body that says its length is refused on that header alone. One sent in
 * chunks with no length is counted as it arrives and refused when it passes
 * the limit. A request with no body is passed on untouched.
 *
 * The server mounts it once, in front of every route, after CORS so a
 * browser can read the refusal.
 */
export const requestBodyLimit: MiddlewareHandler = bodyLimit({
  maxSize: MAX_REQUEST_BODY_BYTES,
  onError: (c) =>
    c.json(
      {
        error: {
          message: REQUEST_BODY_TOO_LARGE,
          type: "invalid_request_error",
        },
      },
      413,
    ),
});

/**
 * Request-body helpers shared by the route files.
 *
 * `parseBody` reads a clone so the original body stays readable, and turns a
 * missing or malformed JSON body into `null` for the route's schema to judge.
 */
export const parseBody = async (raw: Request) =>
  await raw
    .clone()
    .json()
    .catch(() => null);

/** Validation failures throw so they render as the standard error envelope. */
export const parsed = <T>(
  result: {
    success: boolean;
    data?: T;
    error?: { issues: { message?: string }[] };
  },
  fallback: string,
): T => {
  if (!result.success || result.data === undefined) {
    throw new ServiceError(
      "UNPROCESSABLE",
      result.error?.issues[0]?.message ?? fallback,
    );
  }
  return result.data;
};

/**
 * Read a request body as BYTES with a hard cap enforced mid-stream (an
 * upload, never JSON). A text reader would UTF-8-decode and corrupt the
 * bytes, and a hostile chunked body (no Content-Length) would be fully
 * buffered before any cap applied. This reader streams: the Content-Length
 * gate is the cheap first refusal, and the running count cancels the stream
 * the moment it passes the cap.
 */
export type CappedBinaryBody =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: "too_large" | "empty" | "unreadable" };

/**
 * Both `Request` and `Response` qualify, the platform's and undici's: the
 * reader only needs these.
 */
interface BinaryBodyCarrier {
  headers: { get(name: string): string | null };
  body: {
    getReader(): {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<void>;
    };
  } | null;
}

export const readCappedBinaryBody = async (
  raw: BinaryBodyCarrier,
  maxBytes: number,
): Promise<CappedBinaryBody> => {
  const declared = Number(raw.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, reason: "too_large" };
  }

  const body = raw.body;
  if (!body) return { ok: false, reason: "empty" };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { ok: false, reason: "too_large" };
      }
      chunks.push(value);
    }
  } catch {
    return { ok: false, reason: "unreadable" };
  }

  if (total === 0) return { ok: false, reason: "empty" };
  return { ok: true, bytes: Buffer.concat(chunks) };
};
