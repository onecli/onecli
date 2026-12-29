import type { Context, MiddlewareHandler } from "hono";
import { NativeHeaders, requestClassOf } from "./native-fetch";

/**
 * The address a caller connected from, handed to better-auth so its rate
 * limits count each caller instead of putting everyone in one bucket.
 *
 * better-auth reads the caller's address only from request headers, never
 * from the connection. With no forwarded-for header (a self-hosted API the
 * browser reaches directly, as the stock compose install does) it would put
 * every caller in one shared bucket per path, so one person's page load
 * could lock everyone out of signing in.
 *
 * The header below is ours: the api-server deletes every copy a client sent
 * and sets it from the TCP connection, right before the auth handler. A
 * client therefore cannot choose its value.
 *
 * better-auth tries `x-forwarded-for` first and this header second. Behind a
 * proxy that sets no header, every caller counts as the proxy.
 *
 * Not closed here: on a directly exposed install a client can send its own
 * single `x-forwarded-for` and be counted under any address it likes.
 * Trusting forwarded-for only from a configured proxy would close it.
 */
export const PEER_ADDRESS_HEADER = "x-onecli-peer-ip";

/**
 * The headers better-auth reads a caller's address from, in order. The
 * first that holds one usable address wins; a missing or unusable one is
 * skipped.
 */
export const CALLER_ADDRESS_HEADERS = ["x-forwarded-for", PEER_ADDRESS_HEADER];

/**
 * The request the auth handler sees: every client-sent copy of the peer
 * header removed, then the connection's own address set. With no address
 * (no socket, as in some tests) the header is left unset and better-auth
 * falls back to the shared bucket.
 */
export const withPeerAddress = (
  request: Request,
  peerAddress: string | undefined,
): Request => {
  const headers = new NativeHeaders(request.headers);
  headers.delete(PEER_ADDRESS_HEADER);
  if (peerAddress) headers.set(PEER_ADDRESS_HEADER, peerAddress);
  const RequestClass = requestClassOf(request);
  return new RequestClass(request, { headers });
};

/**
 * The api-server's middleware for every request: the connection's address
 * in the peer header, every client-sent copy dropped first. `peerOf` reads
 * the connection (the server's own socket, never a header).
 */
export const peerAddressMiddleware =
  (peerOf: (c: Context) => string | undefined): MiddlewareHandler =>
  async (c, next) => {
    c.req.raw = withPeerAddress(c.req.raw, peerOf(c));
    await next();
  };
