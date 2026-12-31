import { EventSourceParserStream } from "eventsource-parser/stream";
import type { ChangeNotice } from "@onecli/api/services/change-feed";
import { apiFetch } from "@/lib/api-fetch";
import { inOrganization } from "./in-organization";
import { v2Refusal } from "./v2-client";

/**
 * `GET /v2/changes`: the stream that says when to read again. A notice
 * names the vaults whose requests changed, or says that notices may have
 * been missed. It never holds a request: the screens read those through
 * their own routes, as always.
 *
 * Read with `fetch`, not the browser's `EventSource`, which can send
 * neither the sign-in's token nor the organization. The type import keeps
 * the server's code out of the browser bundle.
 */
export type { ChangeNotice };

/**
 * How long a stream may say nothing at all before it counts as lost. The
 * server writes a line every 25 seconds, so a minute of silence is a
 * connection that went away without saying so.
 */
export const SILENCE_LIMIT_MS = 60_000;

/** The most text one event may hold. An event is a line of ids. */
const EVENT_SIZE_MAX = 64 * 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * An event as a notice. `null` for one this client does not know, or
 * cannot read: a newer server may send more kinds.
 */
const noticeOf = (
  event: string | undefined,
  data: string,
): ChangeNotice | null => {
  if (event === "resync") return { event: "resync" };
  if (event !== "activity") return null;
  let body: unknown;
  try {
    body = JSON.parse(data);
  } catch {
    return null;
  }
  const vaultIds = isRecord(body) ? body.vaultIds : undefined;
  return Array.isArray(vaultIds) &&
    vaultIds.length > 0 &&
    vaultIds.length <= 100 &&
    vaultIds.every((id): id is string => typeof id === "string")
    ? { event: "activity", vaultIds }
    : null;
};

/**
 * Opens one organization's stream and hands each notice to `onNotice`.
 * Resolves when the server ends the stream, which it does every few
 * minutes. Rejects when the stream is refused (a `V2ApiError`), breaks,
 * goes silent, or `signal` aborts.
 */
export const readChanges = async (
  organizationId: string,
  signal: AbortSignal,
  onNotice: (notice: ChangeNotice) => void,
): Promise<void> => {
  // One signal for the request and its body: the caller's, or silence.
  const stop = new AbortController();
  const abort = () => stop.abort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();

  let silence: ReturnType<typeof setTimeout> | undefined;
  const heard = () => {
    clearTimeout(silence);
    silence = setTimeout(
      () => stop.abort(new Error("The change stream went silent.")),
      SILENCE_LIMIT_MS,
    );
  };

  try {
    heard();
    const res = await apiFetch("/v2/changes", {
      headers: {
        ...inOrganization(organizationId).headers,
        Accept: "text/event-stream",
      },
      signal: stop.signal,
    });
    if (!res.ok) throw await v2Refusal(res);
    if (!res.body) throw new Error("The change stream has no body.");
    const reader = res.body
      .pipeThrough(new TextDecoderStream())
      .pipeThrough(
        new EventSourceParserStream({
          // The server's keep-alive line: nothing to hand on, but heard.
          onComment: heard,
          maxBufferSize: EVENT_SIZE_MAX,
        }),
      )
      .getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done || stop.signal.aborted) return;
      heard();
      const notice = noticeOf(value.event, value.data);
      if (notice) onNotice(notice);
    }
  } finally {
    clearTimeout(silence);
    signal.removeEventListener("abort", abort);
    // Lets go of a body left open: this function may leave mid-stream.
    stop.abort();
  }
};
