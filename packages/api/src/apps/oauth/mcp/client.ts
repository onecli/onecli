import { z } from "zod";
import type { SafeRequester } from "../../../lib/safe-fetch";
import type { McpDiscovery } from "./discovery";

/**
 * OneCLI as an OAuth client of a remote MCP server: how it registers, and
 * the request it makes to the token endpoint.
 *
 * OneCLI registers itself (dynamic registration, RFC 7591) as a public
 * client: PKCE protects the code, and there is no secret to keep. A server
 * that registers no client, or only one with a secret, is not connected.
 */

/** The path of the sign-in's return. */
export const MCP_CALLBACK_PATH = "/v1/apps/remote-mcp/callback";

const CLIENT_NAME = "OneCLI";

const registered = z.object({
  client_id: z.string().min(1).max(2048),
  client_secret: z.string().optional(),
  token_endpoint_auth_method: z.string().optional(),
});

/** Why OneCLI has no client at this server. */
export class McpClientError extends Error {
  constructor(readonly issue: "no_registration" | "registration_refused") {
    super(
      issue === "no_registration"
        ? "This server does not let OneCLI register itself, so OneCLI cannot connect it."
        : "This server refused to register OneCLI as a client.",
    );
    this.name = "McpClientError";
  }
}

/**
 * `native` for a return address on this machine, which a `web` client may
 * not have (OpenID Connect registration). `web` for a hosted install.
 */
const applicationTypeOf = (redirectUri: string): "web" | "native" => {
  const { protocol, hostname } = new URL(redirectUri);
  const loopback =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "[::1]";
  return protocol === "https:" && !loopback ? "web" : "native";
};

/** Register with the server (RFC 7591). The answer is the client's id. */
export const registerMcpClient = async (
  discovery: McpDiscovery,
  redirectUri: string,
  request: SafeRequester,
): Promise<string> => {
  if (!discovery.registrationEndpoint) {
    throw new McpClientError("no_registration");
  }
  const answer = await request(discovery.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      application_type: applicationTypeOf(redirectUri),
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(discovery.scopes.length > 0
        ? { scope: discovery.scopes.join(" ") }
        : {}),
    }),
  });
  if (!answer.ok || (answer.status !== 201 && answer.status !== 200)) {
    throw new McpClientError("registration_refused");
  }
  let json: unknown;
  try {
    json = JSON.parse(answer.body);
  } catch {
    throw new McpClientError("registration_refused");
  }
  const parsed = registered.safeParse(json);
  if (!parsed.success) throw new McpClientError("registration_refused");
  // The server has the last word on the method. One that names no method
  // means `client_secret_basic` (RFC 7591), unless it gave no secret.
  const method =
    parsed.data.token_endpoint_auth_method ??
    (parsed.data.client_secret ? "client_secret_basic" : "none");
  if (method !== "none") throw new McpClientError("registration_refused");
  return parsed.data.client_id;
};

// ── The token endpoint ──────────────────────────────────────────────────

const tokenAnswer = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().positive().optional(),
  refresh_token: z.string().min(1).optional(),
  scope: z.string().optional(),
});

export interface McpTokens {
  accessToken: string;
  refreshToken: string | null;
  /** Seconds since the epoch. null: the server gave no lifetime. */
  expiresAt: number | null;
  /** The scopes granted, when the server says. */
  scopes: string[] | null;
}

/** Why a code was not exchanged. */
export class McpTokenError extends Error {
  constructor(readonly issue: "refused" | "unreachable" | "client_refused") {
    super(
      issue === "unreachable"
        ? "The server's sign-in did not answer. Try again."
        : issue === "client_refused"
          ? "The server no longer knows OneCLI. Start again: OneCLI registers itself anew."
          : "The server's sign-in refused the request. Try again.",
    );
    this.name = "McpTokenError";
  }
}

/** The `error` of a refusal (RFC 6749 section 5.2), when it names one. */
const refusalCode = z.object({ error: z.string() });

/** Exchange an authorization code (with its PKCE verifier) for tokens. */
export const exchangeMcpCode = async (
  server: { tokenEndpoint: string; resource: string; clientId: string },
  grant: { code: string; codeVerifier: string; redirectUri: string },
  request: SafeRequester,
  now: number = Date.now(),
): Promise<McpTokens> => {
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: grant.code,
    redirect_uri: grant.redirectUri,
    client_id: server.clientId,
    code_verifier: grant.codeVerifier,
    resource: server.resource,
  });
  const answer = await request(server.tokenEndpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    },
    body: form.toString(),
  });
  if (!answer.ok) throw new McpTokenError("unreachable");
  let json: unknown = null;
  try {
    json = JSON.parse(answer.body);
  } catch {
    // Not JSON: the status decides below.
  }
  const parsed = tokenAnswer.safeParse(json);
  const bearer =
    parsed.success &&
    (parsed.data.token_type === undefined ||
      parsed.data.token_type.toLowerCase() === "bearer");
  if (answer.status !== 200 || !parsed.success || !bearer) {
    // The client itself was refused: the server dropped the registration.
    const code = refusalCode.safeParse(json);
    throw new McpTokenError(
      code.success && code.data.error === "invalid_client"
        ? "client_refused"
        : "refused",
    );
  }
  return {
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token ?? null,
    expiresAt:
      parsed.data.expires_in === undefined
        ? null
        : Math.floor(now / 1000) + Math.floor(parsed.data.expires_in),
    scopes: parsed.data.scope?.split(/\s+/).filter(Boolean) ?? null,
  };
};
