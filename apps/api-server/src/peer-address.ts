import type { Context } from "hono";
import { getConnInfo } from "@hono/node-server/conninfo";

/**
 * The TCP peer of this request's connection, or undefined when there is no
 * Node socket (a request built in memory, as tests do).
 */
export const peerAddressOf = (c: Context): string | undefined => {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
};
