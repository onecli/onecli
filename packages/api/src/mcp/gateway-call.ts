import { agentGateway } from "../lib/agent-gateway";
import { getGatewayPrivateUrl } from "../lib/env";
import { logger } from "../lib/logger";
import { mcpGatewayOrigin } from "../lib/public-origins";
import { ONECLI_USER_AGENT } from "../lib/user-agent";

/**
 * One call of an agent session to a service, sent through the gateway by
 * its address form (`<gateway>/r/<host>/<path>`) with the session's own
 * token. The gateway does everything it does for a proxied call: the token
 * check, the vault's permissions, a held approval, the credential, the
 * request log. Nothing is decided here about what the session may do.
 *
 * The token is only ever one the MCP endpoint checked first. The gateway
 * blocks an address that sends it wrong tokens, and every call from here
 * comes from this server's address.
 */

/** The most of an answer's body that is read. The rest is cut. */
export const MAX_REPLY_BYTES = 256 * 1024;

/**
 * How long one call may take. Above the gateway's hold of a call that waits
 * for a person (180 seconds), so the gateway's own answer arrives first.
 */
export const CALL_TIMEOUT_MS = 190_000;

/** Calls one session may have open at once, on this copy of the server. */
export const MAX_CALLS_AT_ONCE = 8;

/** The header that names one of two services that answer on a host. */
export const SERVICE_ID_HEADER = "x-onecli-service-id";

/**
 * Asks the gateway to hold a call that needs a person's approval on its
 * connection, and not to keep it and answer at once: a chat app has no
 * later step that would read a kept call's answer.
 */
const KEEP_HEADER = "x-onecli-keep";

/**
 * On an answer the gateway made by deciding the call itself (a refusal, a
 * held call it gave up on), and on none it passes on. An answer of its own
 * about the service (it could not be reached) carries none and is shown as
 * any answer: its words say what happened.
 */
const DECISION_HEADER = "x-onecli-decision";

/**
 * The gateway's headers a caller may set: the grouping of calls that share
 * one approval. Its own words tell an agent to send them. The service to
 * use travels as `GatewayCall.serviceId`.
 */
const CALLER_GATEWAY_HEADERS = new Set([
  "x-onecli-batch",
  "x-onecli-batch-label",
  "x-onecli-batch-total",
]);

/**
 * Never sent on, whoever wrote them: a credential of the caller's (the
 * gateway adds the service's own), what names the route, and what belongs
 * to one hop.
 */
const DROPPED_HEADERS = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "host",
  "content-length",
  "forwarded",
  "via",
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
]);

const isSentOn = (name: string): boolean => {
  if (name.startsWith("x-onecli-")) return CALLER_GATEWAY_HEADERS.has(name);
  return !DROPPED_HEADERS.has(name) && !name.startsWith("x-forwarded-");
};

const SHOWN_HEADERS = new Set([
  "content-type",
  "location",
  "link",
  "retry-after",
  "etag",
]);

/** Of an answer's headers, the ones an agent acts on. */
const isShown = (name: string): boolean =>
  SHOWN_HEADERS.has(name) || /^(x-)?rate-?limit/.test(name);

/**
 * Where this server reaches the gateway with a session's token, by the
 * address form. The address the operator named for it, when one is
 * (`ONECLI_MCP_GATEWAY_URL`). Else: a gateway that serves agents over TLS
 * refuses the token in plain, so there the address is the one agents are
 * told. Otherwise the private address, when one is set, since the public
 * one may not be reachable from here.
 *
 * The gateway's internal port (`GATEWAY_INTERNAL_PORT`) does not serve the
 * address form. Where the private address is that port and agents are told
 * plain http, the operator names a port that does.
 */
const gatewayAddress = (): URL => {
  const named = mcpGatewayOrigin();
  if (named) return new URL(named);
  const gateway = agentGateway();
  if (gateway.scheme === "https") return new URL(`https://${gateway.address}`);
  return new URL(getGatewayPrivateUrl() ?? `http://${gateway.address}`);
};

/**
 * An address the gateway rewrote to go through itself (`Location`, `Link`),
 * turned back to the service's own. Any other address is left as it is.
 */
const serviceAddress = (address: string, gatewayHost: string): string => {
  for (const scheme of ["https", "http"]) {
    const base = `${scheme}://${gatewayHost}/r/`;
    if (address.toLowerCase().startsWith(base)) {
      return `https://${address.slice(base.length)}`;
    }
  }
  return address;
};

export interface GatewayCall {
  /** The session that calls, for the count of its open calls. */
  sessionId: string;
  /** The session's own token, checked by the caller. */
  token: string;
  method: string;
  /** The service's own address. */
  url: URL;
  /** The caller's headers. The ones in `DROPPED_HEADERS` are left out. */
  headers: Record<string, string>;
  body?: string;
  /** The service to use where more than one answers on the host. */
  serviceId?: string;
  /** Aborts when the caller hangs up. */
  signal: AbortSignal;
}

export interface GatewayAnswer {
  status: number;
  /** Why the gateway answered itself, or null for the service's answer. */
  decision: string | null;
  headers: [name: string, value: string][];
  /** The body as text, up to the cap. null: none, or one that is not text. */
  text: string | null;
  /** What to know about the body beside it: it was cut, or is not text. */
  note: string | null;
}

export type GatewayCallResult =
  | { kind: "answered"; answer: GatewayAnswer }
  /** The session has `MAX_CALLS_AT_ONCE` open. Nothing was sent. */
  | { kind: "busy" }
  | { kind: "timed_out" }
  /** The gateway was not reached, or the caller hung up. */
  | { kind: "failed" };

const requestHeaders = (call: GatewayCall): Headers => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(call.headers)) {
    if (isSentOn(name.toLowerCase())) headers.set(name, value);
  }
  if (call.serviceId !== undefined) {
    headers.set(SERVICE_ID_HEADER, call.serviceId);
  }
  if (call.body !== undefined && !headers.has("content-type")) {
    headers.set("content-type", "application/json");
  }
  headers.set(KEEP_HEADER, "false");
  // The service is told who calls: the caller's own word, else OneCLI's.
  if (!headers.has("user-agent")) headers.set("user-agent", ONECLI_USER_AGENT);
  headers.set("authorization", `Bearer ${call.token}`);
  return headers;
};

/** Reads a body up to the cap and drops the rest unread. */
const readBody = async (
  res: Response,
): Promise<Pick<GatewayAnswer, "text" | "note">> => {
  if (!res.body) return { text: null, note: null };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let kept = 0;
  let cut = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const room = MAX_REPLY_BYTES - kept;
    if (value.byteLength > room) {
      chunks.push(value.subarray(0, room));
      kept += room;
      cut = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    kept += value.byteLength;
  }
  if (kept === 0) return { text: null, note: null };
  let text: string;
  try {
    // A cut can fall inside a character: `stream` leaves that piece out.
    text = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.concat(chunks),
      { stream: cut },
    );
  } catch {
    const type = res.headers.get("content-type") ?? "no content type";
    return {
      text: null,
      note: `The body is not text (${type}) and is not shown.`,
    };
  }
  if (!cut) return { text, note: null };
  // The length a service says is of the bytes it sent, which are not the
  // bytes read when it compressed them.
  const said = res.headers.has("content-encoding")
    ? null
    : res.headers.get("content-length");
  // Counted from the text: a character the cut fell inside is not shown.
  const shown = Buffer.byteLength(text);
  return {
    text,
    note: `The body was cut: the first ${shown} bytes${said ? ` of ${said}` : ""} are shown. Ask the service for less.`,
  };
};

const answerOf = async (
  res: Response,
  gatewayHost: string,
): Promise<GatewayAnswer> => {
  const headers: [string, string][] = [];
  for (const [name, value] of res.headers) {
    if (!isShown(name)) continue;
    if (name === "location") {
      headers.push([name, serviceAddress(value, gatewayHost)]);
    } else if (name === "link") {
      headers.push([
        name,
        value.replace(
          /<([^>]*)>/g,
          (_, address: string) => `<${serviceAddress(address, gatewayHost)}>`,
        ),
      ]);
    } else {
      headers.push([name, value]);
    }
  }
  return {
    status: res.status,
    decision: res.headers.get(DECISION_HEADER),
    headers,
    ...(await readBody(res)),
  };
};

const openCalls = new Map<string, number>();

export const callThroughGateway = async (
  call: GatewayCall,
): Promise<GatewayCallResult> => {
  const open = openCalls.get(call.sessionId) ?? 0;
  if (open >= MAX_CALLS_AT_ONCE) return { kind: "busy" };
  openCalls.set(call.sessionId, open + 1);
  const timeout = AbortSignal.timeout(CALL_TIMEOUT_MS);
  try {
    const gateway = gatewayAddress();
    const { host, pathname, search } = call.url;
    const res = await fetch(`${gateway.origin}/r/${host}${pathname}${search}`, {
      method: call.method,
      headers: requestHeaders(call),
      body: call.body,
      // A redirect is the agent's to follow, as a call of its own.
      redirect: "manual",
      signal: AbortSignal.any([call.signal, timeout]),
    });
    return { kind: "answered", answer: await answerOf(res, gateway.host) };
  } catch (err) {
    if (timeout.aborted) return { kind: "timed_out" };
    // A caller that hung up is not a fault of the gateway's.
    if (!call.signal.aborted) {
      logger.warn(
        {
          sessionId: call.sessionId,
          reason: err instanceof Error ? err.name : "unknown",
        },
        "an MCP call did not reach the gateway",
      );
    }
    return { kind: "failed" };
  } finally {
    const left = (openCalls.get(call.sessionId) ?? 1) - 1;
    if (left > 0) openCalls.set(call.sessionId, left);
    else openCalls.delete(call.sessionId);
  }
};
