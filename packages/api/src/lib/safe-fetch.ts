import { lookup } from "node:dns/promises";
import type { LookupFunction } from "node:net";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { readCappedBinaryBody } from "./request-body";
import { ONECLI_USER_AGENT } from "./user-agent";

/**
 * Outbound fetcher for an address somebody else chose: a document an admin
 * named, or the identity document of a chat app that connects over MCP.
 * Guards: https-only, and a host is refused when any address it resolves to
 * is private, loopback, link-local, ULA, benchmark, multicast or broadcast.
 * Redirects are not followed and the response is capped at 1 MB. Callers
 * never reflect bodies into errors. The connection goes to an address that
 * was checked: the socket's own lookup is pinned to it, so a DNS answer that
 * changes between the check and the connect (rebinding) is never used. The
 * URL keeps its hostname, so SNI, Host and the certificate check are the
 * usual ones.
 */

export type SafeFetchResult =
  | { ok: true; status: number; body: string }
  | { ok: false; reason: string };

/** A {@link safeRequest} answer: the same, with the response's headers. */
export type SafeRequestResult =
  | {
      ok: true;
      status: number;
      body: string;
      /** A response header by name; null when absent. */
      header: (name: string) => string | null;
    }
  | { ok: false; reason: string };

/** `safeRequest`, or a stand-in a test passes in its place. */
export type SafeRequester = (
  rawUrl: string,
  request?: SafeRequest,
) => Promise<SafeRequestResult>;

/**
 * What a request sends, for a caller that does more than read a document
 * (an OAuth token or registration request). The guards are the same.
 */
export interface SafeRequest {
  method?: "GET" | "POST";
  /** Sent as they are, next to the user agent. Never logged. */
  headers?: Record<string, string>;
  body?: string;
}

/** `safeFetch`, or a stand-in a test passes in its place. */
export type SafeFetcher = (rawUrl: string) => Promise<SafeFetchResult>;

export type AddressLookup = (
  host: string,
) => Promise<ReadonlyArray<{ address: string; family: number }>>;

const resolveAll: AddressLookup = (host) => lookup(host, { all: true });

/** A socket lookup that answers every host with the one checked address. */
export const pinnedLookup =
  (pinned: { address: string; family: number }): LookupFunction =>
  (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [{ address: pinned.address, family: pinned.family }]);
    } else {
      callback(null, pinned.address, pinned.family);
    }
  };

const MAX_BODY_BYTES = 1_000_000;

const isPrivateV4 = (ip: string): boolean => {
  const parts = ip.split(".").map(Number);
  const [a, b] = [parts[0] ?? 0, parts[1] ?? 0];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 || // multicast 224/4, reserved 240/4, broadcast
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) // benchmark 198.18/15
  );
};

const isPrivateV6 = (ip: string): boolean => {
  const lower = ip.toLowerCase();
  return (
    lower === "::1" ||
    lower === "::" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") || // ULA fc00::/7
    lower.startsWith("fe8") ||
    lower.startsWith("fe9") ||
    lower.startsWith("fea") ||
    lower.startsWith("feb") || // link-local fe80::/10
    lower.startsWith("ff") || // multicast ff00::/8
    lower.startsWith("::ffff:") // v4-mapped in hex form
  );
};

const isPrivateAddress = (ip: string): boolean => {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (mapped) return isPrivateV4(mapped);
  return isIP(ip) === 4 ? isPrivateV4(ip) : isPrivateV6(ip);
};

export const safeFetch = (
  rawUrl: string,
  resolve: AddressLookup = resolveAll,
): Promise<SafeFetchResult> => safeRequest(rawUrl, {}, resolve);

/**
 * {@link safeFetch} for a request with a method, headers or a body, whose
 * answer's headers are read too. Every guard is the same one.
 */
export const safeRequest = async (
  rawUrl: string,
  request: SafeRequest = {},
  resolve: AddressLookup = resolveAll,
): Promise<SafeRequestResult> => {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "Not a valid URL" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "Only https URLs are allowed" };
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return { ok: false, reason: "Internal hostnames are not allowed" };
  }
  let targets: { address: string; family: number }[];
  try {
    const literal = isIP(host);
    targets = literal
      ? [{ address: host, family: literal }]
      : [...(await resolve(host))];
  } catch {
    return { ok: false, reason: "Hostname does not resolve" };
  }
  const [pinned] = targets;
  if (!pinned) {
    return { ok: false, reason: "Hostname does not resolve" };
  }
  if (targets.some((target) => isPrivateAddress(target.address))) {
    return { ok: false, reason: "URL resolves to a private address" };
  }

  const dispatcher = new Agent({ connect: { lookup: pinnedLookup(pinned) } });
  try {
    return await fetchCapped(url, dispatcher, request);
  } finally {
    void dispatcher.close();
  }
};

const fetchCapped = async (
  url: URL,
  dispatcher: Agent,
  request: SafeRequest,
): Promise<SafeRequestResult> => {
  let res: Awaited<ReturnType<typeof undiciFetch>>;
  try {
    res = await undiciFetch(url, {
      dispatcher,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      method: request.method ?? "GET",
      headers: { ...request.headers, "user-agent": ONECLI_USER_AGENT },
      ...(request.body === undefined ? {} : { body: request.body }),
    });
  } catch {
    return { ok: false, reason: "Request failed or timed out" };
  }
  if (res.status >= 300 && res.status < 400) {
    return {
      ok: false,
      reason: "URL redirects. Provide the final (post-redirect) URL",
    };
  }
  // Counted as it arrives: a body that says no length, or a wrong one, is
  // dropped at the cap and never held whole.
  const read = await readCappedBinaryBody(res, MAX_BODY_BYTES);
  if (!read.ok && read.reason === "too_large") {
    return { ok: false, reason: "Response is too large" };
  }
  if (!read.ok && read.reason === "unreadable") {
    return { ok: false, reason: "Request failed or timed out" };
  }
  return {
    ok: true,
    status: res.status,
    body: read.ok ? new TextDecoder().decode(read.bytes) : "",
    header: (name) => res.headers.get(name),
  };
};
