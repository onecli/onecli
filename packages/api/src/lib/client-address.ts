import { existsSync, readFileSync } from "node:fs";
import { BlockList, isIP } from "node:net";
import type { Context } from "hono";
import { logger } from "./logger";
import { PEER_ADDRESS_HEADER } from "./auth-peer-address";

/** How a build reads a caller's address in front of its own network. */
export type CallerAddress = (c: Context) => string;

let buildAddress: CallerAddress | null = null;

/**
 * The build's own reader (`ApiHooks.callerAddress`), installed by
 * `ensureEditionDefaults`. `null` (the default): the reader below.
 */
export const initCallerAddress = (reader: CallerAddress | null): void => {
  buildAddress = reader;
};

/**
 * The caller's address, for throttling only, never for an access decision.
 *
 * A build that knows its network in front of the api gives its own reader.
 * Otherwise: the address of the connection, which the api-server sets in
 * its own header after dropping every copy a client sent. A forwarded-for
 * header counts only when that connection comes from a proxy the operator
 * listed in `ONECLI_TRUSTED_PROXIES`, and then only the address the proxy
 * put rightmost, the one it saw. No CDN header counts here: a caller could
 * set one.
 */
export const clientAddress = (c: Context): string =>
  buildAddress ? buildAddress(c) : connectionAddress(c);

const connectionAddress = (c: Context): string => {
  const peer = c.req.header(PEER_ADDRESS_HEADER)?.trim();
  if (!peer) {
    warnUnknownOnce();
    return "unknown";
  }
  if (!isTrustedProxy(peer)) {
    if (c.req.header("x-forwarded-for")) warnUntrustedOnce(peer);
    return peer;
  }
  const hops = (c.req.header("x-forwarded-for") ?? "")
    .split(",")
    .map((hop) => hop.trim())
    .filter((hop) => isIP(hop) !== 0);
  return hops.at(-1) ?? peer;
};

let trusted: { raw: string; list: BlockList } | null = null;

/**
 * The proxies whose forwarded-for header is believed: addresses or CIDR
 * ranges, comma-separated. `none`: no proxy. An entry that is not one is
 * skipped, so a typo trusts less, never more.
 *
 * Unset or empty: this host. A proxy on the same machine reaches the api
 * from loopback, or, when the api runs in Docker with its port published on
 * loopback only (the shipped compose's default), from the container
 * network's gateway, Docker's port forwarder. With the port published on
 * any other address that forwarder carries outside callers too, so the
 * gateway is then not believed.
 */
const trustedProxies = (): BlockList => {
  const raw = process.env.ONECLI_TRUSTED_PROXIES?.trim() ?? "";
  if (trusted?.raw === raw) return trusted.list;
  const list = new BlockList();
  const entries =
    raw === ""
      ? [
          "127.0.0.1",
          "::1",
          ...(publishedOnLoopbackOnly() ? defaultGateway() : []),
        ]
      : raw.toLowerCase() === "none"
        ? []
        : raw.split(",");
  for (const entry of entries) {
    const value = entry.trim();
    if (!value) continue;
    const [address = "", bits] = value.split("/");
    const family = isIP(address);
    if (family === 0) continue;
    const type = family === 4 ? "ipv4" : "ipv6";
    if (bits === undefined) {
      list.addAddress(address, type);
      continue;
    }
    const prefix = Number(bits);
    const max = family === 4 ? 32 : 128;
    if (!/^\d+$/.test(bits) || prefix > max) continue;
    list.addSubnet(address, prefix, type);
  }
  trusted = { raw, list };
  return list;
};

/** In Docker, with the published port bound to loopback (unset means so). */
const publishedOnLoopbackOnly = (): boolean => {
  if (!existsSync("/.dockerenv")) return false;
  const bind = process.env.ONECLI_BIND_HOST?.trim() ?? "";
  return (
    bind === "" ||
    bind === "localhost" ||
    bind === "::1" ||
    bind.startsWith("127.")
  );
};

/**
 * The IPv4 default gateway from the Linux route table, or nothing. The
 * table writes the address as little-endian hex.
 */
const defaultGateway = (): string[] => {
  let table: string;
  try {
    table = readFileSync("/proc/net/route", "utf8");
  } catch {
    return [];
  }
  for (const line of table.split("\n").slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/);
    if (
      destination !== "00000000" ||
      !gateway ||
      !/^[0-9A-F]{8}$/i.test(gateway)
    )
      continue;
    const bytes = gateway.match(/../g)?.map((pair) => parseInt(pair, 16)) ?? [];
    const address = bytes.reverse().join(".");
    if (address !== "0.0.0.0") return [address];
  }
  return [];
};

let warned = false;

const warnUntrustedOnce = (peer: string) => {
  if (warned) return;
  warned = true;
  logger.warn(
    { peer, setting: "ONECLI_TRUSTED_PROXIES" },
    "X-Forwarded-For came from a peer that is not a trusted proxy, so it was ignored and callers are counted by connection. If a reverse proxy sits in front of the api at this address, add it to ONECLI_TRUSTED_PROXIES.",
  );
};

let warnedUnknown = false;

/**
 * No address at all: the server in front set no peer header. Every such
 * caller is then counted as one, which is the safe way round (a limit for
 * an address becomes a limit for everybody) and looks, from outside, like
 * agents refused for no reason. Said once, so an operator can see why.
 */
const warnUnknownOnce = () => {
  if (warnedUnknown) return;
  warnedUnknown = true;
  logger.warn(
    { header: PEER_ADDRESS_HEADER },
    "A call reached the api with no caller address (the peer header is not set), so callers with no address are counted together as one: the limits that count by address (sign-ups) are then shared by all of them. The api-server sets this header itself. If another server runs this api, it must set it from the connection.",
  );
};

/** Node reports an IPv4 peer of a dual-stack socket as `::ffff:a.b.c.d`. */
const unmapped = (address: string): string =>
  address.toLowerCase().startsWith("::ffff:") && isIP(address.slice(7)) === 4
    ? address.slice(7)
    : address;

/**
 * The address a limit counts by, where one machine may hold many. An IPv4
 * address counts as itself. An IPv6 address counts as its /64: a machine is
 * commonly given a whole /64, so a limit on each address of it would be no
 * limit. Whatever is not an address (`unknown`) is returned as it is.
 */
export const countedAddress = (address: string): string => {
  const plain = unmapped(address).split("%")[0] ?? "";
  if (isIP(plain) !== 6) return unmapped(address);
  // `::` stands for the groups left out. An IPv4 tail is the last two
  // groups, so it is never among the first four.
  const [head = "", tail] = plain.toLowerCase().split("::");
  const groups = (part: string) => (part === "" ? [] : part.split(":"));
  const left = groups(head);
  const right = groups(tail ?? "");
  const tailGroups = right.at(-1)?.includes(".")
    ? right.length + 1
    : right.length;
  const zeros = Array<string>(Math.max(0, 8 - left.length - tailGroups)).fill(
    "0",
  );
  const network = [...left, ...zeros, ...right]
    .slice(0, 4)
    .map((group) => parseInt(group, 16).toString(16));
  return `${network.join(":")}::/64`;
};

const isTrustedProxy = (peer: string): boolean => {
  const address = unmapped(peer);
  const family = isIP(address);
  if (family === 0) return false;
  return trustedProxies().check(address, family === 4 ? "ipv4" : "ipv6");
};
