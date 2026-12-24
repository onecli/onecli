import { z } from "@hono/zod-openapi";
import type { OpenAPIHono } from "@hono/zod-openapi";
import { streamSSE } from "hono/streaming";
import type { ApiEnv } from "../../types";
import { logger } from "../logger";
import { changeHub } from "../../services/change-hub";
import {
  STREAMS_PER_PERSON,
  openChangeFeed,
  takeSeat,
} from "../../services/change-feed";
import type { ChangeFeed, ChangeNotice } from "../../services/change-feed";
import { errorJson, errorResponse } from "./errors";
import { v2Route } from "./route";

/**
 * `GET /v2/changes`: a stream that says when to read again.
 *
 * The dashboard keeps one open for the organization on screen, so a request
 * an agent makes shows without a reload. A notice names the vaults whose
 * requests changed and nothing of the requests: its reader asks the other
 * routes, which check it as they always do. So no route's answer is ever
 * sent twice, and this one holds no value, host or path.
 *
 * A signed-in person only (`keys: false`). The sign-in is checked as the
 * stream opens, like any call, and the stream ends by itself after
 * {@link STREAM_LIFETIME_MS}: its reader opens it again and is checked
 * again, so no stream outlives its sign-in or its membership by more.
 */
const CHANGES_AUTH = { requireWorkspace: false, keys: false } as const;

/** How long a stream lives before the server ends it. */
export const STREAM_LIFETIME_MS = 5 * 60_000;
/**
 * A stream lives up to this much longer, by chance, so streams opened
 * together (after a restart) do not all come back together.
 */
export const STREAM_LIFETIME_SPREAD_MS = 30_000;
/**
 * How often a line that says nothing is written. Under the idle time of the
 * proxies in front (a minute is common), so none of them closes a stream
 * that is only quiet.
 */
export const KEEP_ALIVE_MS = 25_000;
/** A comment line: the reader's parser skips it. */
const KEEP_ALIVE = ": keep-alive\n\n";
/** How long a person with every seat taken is asked to wait. */
const SEAT_RETRY_SECONDS = 30;

const log = logger.child({ component: "change-stream" });

export const streamChangesRoute = v2Route({
  method: "get",
  path: "/changes",
  auth: "user",
  authOptions: CHANGES_AUTH,
  summary: "Stream changes",
  description:
    'A stream of server-sent events that says when to read again, for a page that shows requests as they happen. It names what changed and where, never the data: read that through its own route. Two events. `activity`, with data `{"vaultIds": ["..."]}`: agents made requests on these vaults, or a request held on one was answered. Each id is a vault you can use now. `resync`, with data `{}`: notices may have been missed, so read again whatever you show. The first event is always a `resync`. Notices are batched: one names every vault that changed since the last. A line that starts with `:` only keeps the connection open. The server ends the stream after about five minutes: open it again. A signed-in person only: a key is refused.',
  responses: {
    200: {
      description:
        "The stream. It stays open until the server ends it or you close it.",
      content: {
        "text/event-stream": {
          schema: z.string().openapi({
            example:
              'event: resync\ndata: {}\n\nevent: activity\ndata: {"vaultIds":["3f2b1c9e-7a4d-4e0b-9c61-5d8a2f0b7e13"]}\n\n',
          }),
        },
      },
    },
    429: errorJson(
      `You already have ${STREAMS_PER_PERSON} of these streams open on this server. Retry-After says how many seconds to wait.`,
    ),
  },
});

/** A notice as an event: its name, and its data without the name. */
const toEvent = (notice: ChangeNotice): { event: string; data: string } => ({
  event: notice.event,
  data: JSON.stringify(
    notice.event === "activity" ? { vaultIds: notice.vaultIds } : {},
  ),
});

const streamLifetimeMs = (): number =>
  STREAM_LIFETIME_MS + Math.floor(Math.random() * STREAM_LIFETIME_SPREAD_MS);

export const registerChangeRoutes = (app: OpenAPIHono<ApiEnv>) => {
  app.openapi(streamChangesRoute, (c) => {
    const caller = c.get("auth");
    const giveSeatBack = takeSeat(caller.userId);
    if (!giveSeatBack) {
      c.header("Retry-After", String(SEAT_RETRY_SECONDS));
      return errorResponse(
        c,
        "rate_limited",
        "Too many live connections are open for you. Close a tab, or try again shortly.",
      );
    }
    // A proxy that holds an answer back until it is whole would hold every
    // notice back for good.
    c.header("X-Accel-Buffering", "no");
    return streamSSE(c, async (stream) => {
      let feed: ChangeFeed | null = null;
      let keepAlive: ReturnType<typeof setInterval> | undefined;
      let lifetime: ReturnType<typeof setTimeout> | undefined;
      try {
        feed = openChangeFeed(changeHub(), caller, (notice) =>
          stream.writeSSE(toEvent(notice)),
        );
        keepAlive = setInterval(
          () => void stream.write(KEEP_ALIVE),
          KEEP_ALIVE_MS,
        );
        // Until the reader goes away, or the stream has lived its time.
        await new Promise<void>((resolve) => {
          stream.onAbort(resolve);
          lifetime = setTimeout(resolve, streamLifetimeMs());
        });
      } catch {
        // Caught here so it reaches the log: one that left this function
        // would be printed to the console instead. The stream just ends.
        log.error("a change stream failed");
      } finally {
        feed?.close();
        clearInterval(keepAlive);
        clearTimeout(lifetime);
        giveSeatBack();
      }
    });
  });
};
