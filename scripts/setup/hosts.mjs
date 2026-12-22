// Host spellings for the bind address: the same address goes into a URL, a
// socket connect and an agent's host:port, and an IPv6 literal is written
// differently in each.

import { isIPv6 } from "node:net";

export const LOOPBACK_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  "::1",
  "[::1]",
]);
export const WILDCARD_HOSTS = new Set(["0.0.0.0", "::", "[::]"]);

/** The address alone: a bracketed IPv6 literal loses its brackets. */
export const plainHost = (host) => host.replace(/^\[(.*)\]$/, "$1");

/** The host as it goes before `:port` in a URL: an IPv6 literal in brackets. */
export const hostForUrl = (host) => {
  const plain = plainHost(host);
  return isIPv6(plain) ? `[${plain}]` : plain;
};

/** Where this machine reaches a port published on `bind`: a wildcard answers on loopback. */
export const localProbeHost = (bind) => {
  const plain = plainHost(bind);
  if (plain === "0.0.0.0") return "127.0.0.1";
  if (plain === "::") return "::1";
  return plain;
};

/** Whether the bind is an IPv6 literal, bracketed or not. */
export const isIPv6Bind = (bind) => isIPv6(plainHost(bind));
