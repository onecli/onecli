import { z } from "zod";
import type { SafeRequester } from "../../../lib/safe-fetch";

/**
 * What a remote MCP server says about signing in to it, found from its URL
 * alone (the MCP authorization spec):
 *
 * 1. The server is asked without a token. Its 401 names its protected
 *    resource metadata (RFC 9728) in `WWW-Authenticate`; without that, the
 *    well-known addresses are tried.
 * 2. That document names the authorization server, whose own metadata is
 *    read (RFC 8414, then OpenID Connect discovery). An older server with
 *    no resource document is its own authorization server.
 *
 * Every address here was chosen by the server, so each is read through the
 * guarded request (`lib/safe-fetch.ts`). Nothing a server answers is put in
 * an error: a person reads one of the fixed sentences below.
 */

export type DiscoveryIssue =
  | "unreachable"
  | "no_sign_in"
  | "not_oauth"
  | "mismatch"
  | "no_pkce";

const ISSUE_WORDS: Record<DiscoveryIssue, string> = {
  unreachable:
    "OneCLI could not reach this server. Check the URL, and that the server is on the public internet.",
  no_sign_in:
    "This server did not ask for a sign-in. OneCLI connects servers that use OAuth.",
  not_oauth:
    "This server does not say how to sign in with OAuth, so OneCLI cannot connect it.",
  mismatch:
    "This server's sign-in details name another server, so OneCLI did not use them.",
  no_pkce:
    "This server's sign-in does not support PKCE (S256), which OneCLI requires.",
};

/** A refusal with the sentence a person reads. */
export class McpDiscoveryError extends Error {
  constructor(readonly issue: DiscoveryIssue) {
    super(ISSUE_WORDS[issue]);
    this.name = "McpDiscoveryError";
  }
}

export interface McpDiscovery {
  /** The `resource` to name in every authorization and token request. */
  resource: string;
  issuer: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  /** Where a client registers itself (RFC 7591), when the server has one. */
  registrationEndpoint: string | null;
  /** The authorization response names its issuer (RFC 9207). */
  returnsIssuer: boolean;
  scopes: string[];
}

const httpsUrl = z
  .string()
  .max(2048)
  .refine(
    (value) => URL.canParse(value) && new URL(value).protocol === "https:",
  );

const resourceDocument = z.object({
  resource: httpsUrl,
  authorization_servers: z.array(httpsUrl).min(1),
  scopes_supported: z.array(z.string()).optional(),
});

const serverDocument = z.object({
  issuer: httpsUrl,
  authorization_endpoint: httpsUrl,
  token_endpoint: httpsUrl,
  registration_endpoint: httpsUrl.optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
  authorization_response_iss_parameter_supported: z.boolean().optional(),
  response_types_supported: z.array(z.string()).optional(),
});

/** The first request of an MCP session: what a client with no token sends. */
const PROBE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "OneCLI", version: "1" },
  },
});

const MAX_SCOPES = 64;
const SCOPE_TOKEN = /^[\x21\x23-\x5b\x5d-\x7e]{1,200}$/;

const cleanScopes = (scopes: readonly string[]): string[] =>
  [...new Set(scopes.filter((scope) => SCOPE_TOKEN.test(scope)))].slice(
    0,
    MAX_SCOPES,
  );

/** Where another challenge starts: `, Scheme` before a parameter or the end. */
const NEXT_CHALLENGE =
  /,\s*[A-Za-z][\w-]*(?=\s*$|\s*,|\s+[\w-]+\s*=|\s+[\w+/.~-]+=*\s*(?:,|$))/;

/**
 * The parameters of the `Bearer` challenge in a `WWW-Authenticate` header,
 * which may list several challenges (`Basic realm="x", Bearer ...`), in any
 * order. null when none is `Bearer`.
 */
const bearerChallenge = (header: string | null): string | null => {
  if (!header) return null;
  // Schemes are looked for outside quoted values, which may hold anything.
  const outside = header.replace(
    /"(?:[^"\\]|\\.)*"/g,
    (quoted) => `"${"x".repeat(quoted.length - 2)}"`,
  );
  const start = /(?:^|,)\s*bearer(?:\s+|$)/i.exec(outside);
  if (!start) return null;
  const from = start.index + start[0].length;
  const next = NEXT_CHALLENGE.exec(outside.slice(from));
  return header.slice(from, next ? from + next.index : undefined);
};

/** One quoted parameter of the `Bearer` challenge. */
const challengeParam = (header: string | null, name: string): string | null => {
  const params = bearerChallenge(header);
  if (params === null) return null;
  return (
    new RegExp(`(?:^|[\\s,])${name}="([^"]*)"`, "i").exec(params)?.[1] ?? null
  );
};

const sameUrl = (a: string, b: string): boolean =>
  a.replace(/\/+$/, "") === b.replace(/\/+$/, "");

/**
 * Whether a resource document speaks for the server: its `resource` is the
 * server's URL, or a parent of it on the same host (a document for a whole
 * API that the MCP endpoint is part of).
 */
const coversServer = (resource: string, serverUrl: string): boolean => {
  if (sameUrl(resource, serverUrl)) return true;
  const base = resource.replace(/\/+$/, "");
  return (
    new URL(base).origin === new URL(serverUrl).origin &&
    serverUrl.startsWith(`${base}/`)
  );
};

const readJson = async (
  request: SafeRequester,
  url: string,
): Promise<unknown> => {
  const answer = await request(url, {
    headers: { accept: "application/json" },
  });
  // A request that failed says nothing about the server: it is not read as
  // "no such document", which would take an older server's path.
  if (!answer.ok) throw new McpDiscoveryError("unreachable");
  if (answer.status !== 200) return null;
  try {
    return JSON.parse(answer.body) as unknown;
  } catch {
    return null;
  }
};

/** Where a server's own metadata may be, per RFC 8414 and OpenID discovery. */
const serverDocumentUrls = (issuer: string): string[] => {
  const { origin, pathname } = new URL(issuer);
  const path = pathname.replace(/\/+$/, "");
  return path
    ? [
        `${origin}/.well-known/oauth-authorization-server${path}`,
        `${origin}/.well-known/openid-configuration${path}`,
        `${origin}${path}/.well-known/openid-configuration`,
      ]
    : [
        `${origin}/.well-known/oauth-authorization-server`,
        `${origin}/.well-known/openid-configuration`,
      ];
};

const readServer = async (
  request: SafeRequester,
  issuer: string,
): Promise<z.infer<typeof serverDocument>> => {
  let found = false;
  for (const url of serverDocumentUrls(issuer)) {
    const parsed = serverDocument.safeParse(await readJson(request, url));
    if (!parsed.success) continue;
    found = true;
    // RFC 8414 section 3.3: a document for another issuer is not this one's.
    if (sameUrl(parsed.data.issuer, issuer)) return parsed.data;
  }
  throw new McpDiscoveryError(found ? "mismatch" : "not_oauth");
};

/**
 * Discover how to sign in to the MCP server at `serverUrl` (already read by
 * `parseMcpServerUrl`). Throws an {@link McpDiscoveryError}.
 */
export const discoverMcpServer = async (
  serverUrl: string,
  request: SafeRequester,
): Promise<McpDiscovery> => {
  const probe = await request(serverUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: PROBE,
  });
  if (!probe.ok) throw new McpDiscoveryError("unreachable");
  if (probe.status >= 200 && probe.status < 300) {
    throw new McpDiscoveryError("no_sign_in");
  }
  const challenge = probe.header("www-authenticate");
  const named = challengeParam(challenge, "resource_metadata");
  const { origin, pathname } = new URL(serverUrl);
  const candidates = [
    ...(named && httpsUrl.safeParse(named).success ? [named] : []),
    ...(pathname === "/"
      ? []
      : [`${origin}/.well-known/oauth-protected-resource${pathname}`]),
    `${origin}/.well-known/oauth-protected-resource`,
  ];

  let resource: z.infer<typeof resourceDocument> | null = null;
  let wrongResource = false;
  for (const url of [...new Set(candidates)]) {
    const parsed = resourceDocument.safeParse(await readJson(request, url));
    if (!parsed.success) continue;
    if (coversServer(parsed.data.resource, serverUrl)) {
      resource = parsed.data;
      break;
    }
    wrongResource = true;
  }
  if (!resource && wrongResource) throw new McpDiscoveryError("mismatch");
  // No resource document: an older server, which is its own authorization
  // server. A server that is neither answers `not_oauth` below.
  if (!resource && probe.status !== 401) {
    throw new McpDiscoveryError("not_oauth");
  }

  const issuer = resource?.authorization_servers[0] ?? origin;
  const server = await readServer(request, issuer);
  if (!server.code_challenge_methods_supported?.includes("S256")) {
    throw new McpDiscoveryError("no_pkce");
  }
  if (
    server.response_types_supported &&
    !server.response_types_supported.includes("code")
  ) {
    throw new McpDiscoveryError("not_oauth");
  }

  const asked = challengeParam(challenge, "scope");
  return {
    resource: resource?.resource ?? serverUrl,
    issuer: server.issuer,
    authorizationEndpoint: server.authorization_endpoint,
    tokenEndpoint: server.token_endpoint,
    registrationEndpoint: server.registration_endpoint ?? null,
    returnsIssuer:
      server.authorization_response_iss_parameter_supported === true,
    // The scopes the server asked for on this request, else all it lists.
    scopes: cleanScopes(
      asked ? asked.split(/\s+/) : (resource?.scopes_supported ?? []),
    ),
  };
};
