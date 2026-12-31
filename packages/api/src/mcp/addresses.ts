import {
  MCP_PREFIX,
  OAUTH_PROTECTED_RESOURCE_PREFIX,
} from "../lib/api-surface";
import { mcpOrigin } from "../lib/public-origins";

/**
 * The addresses of the MCP endpoint and of its sign-in, all on the MCP
 * origin (`mcpOrigin`). A chat app connects to the main endpoint, where the
 * person picks the vault as they approve, or to one vault's own endpoint.
 * A vault has its own because an app may take one connection per address.
 */

/**
 * The sign-in's two paths, under a segment of their own: a vault's endpoint
 * is one segment under the prefix, so no vault's id reads as either.
 */
export const MCP_AUTHORIZE_PATH = `${MCP_PREFIX}/oauth/authorize`;
export const MCP_TOKEN_PATH = `${MCP_PREFIX}/oauth/token`;

/**
 * A vault's id as it stands in an address: lower case letters, digits and
 * `-` (16 letters, and a UUID for an older vault). The shape the
 * dashboard's own vault addresses take.
 */
const VAULT_ID_PATTERN = "[a-z0-9-]{1,64}";

/** The path of a vault's own endpoint, as a route pattern. */
export const MCP_VAULT_ROUTE = `${MCP_PREFIX}/:vaultId{${VAULT_ID_PATTERN}}`;

const VAULT_ID = new RegExp(`^${VAULT_ID_PATTERN}$`);

/** The path of an endpoint: the main one, or a vault's own. */
const endpointPath = (vaultId: string | null): string =>
  vaultId === null ? MCP_PREFIX : `${MCP_PREFIX}/${vaultId}`;

/** An endpoint's address. It is also the `resource` an app signs in for. */
export const mcpEndpointUrl = (vaultId: string | null): string =>
  `${mcpOrigin()}${endpointPath(vaultId)}`;

/**
 * The endpoint a `resource` names: `{ vaultId: null }` for the main one, a
 * vault's id for its own, `null` for an address that is not an endpoint of
 * this server. A trailing slash is the same address.
 */
export const readMcpResource = (
  resource: string,
): { vaultId: string | null } | null => {
  const origin = mcpOrigin();
  const address = resource.replace(/\/+$/, "");
  if (address === `${origin}${MCP_PREFIX}`) return { vaultId: null };
  const prefix = `${origin}${MCP_PREFIX}/`;
  if (!address.startsWith(prefix)) return null;
  const vaultId = address.slice(prefix.length);
  return VAULT_ID.test(vaultId) ? { vaultId } : null;
};

/**
 * Where an endpoint's protected resource document is (RFC 9728 §3.1): the
 * well-known path, then the endpoint's own path.
 */
export const protectedResourceUrl = (vaultId: string | null): string =>
  `${mcpOrigin()}${OAUTH_PROTECTED_RESOURCE_PREFIX}${endpointPath(vaultId)}`;

/** An endpoint's protected resource document: who signs its callers in. */
export const protectedResourceDocument = (vaultId: string | null) => ({
  resource: mcpEndpointUrl(vaultId),
  authorization_servers: [mcpOrigin()],
  bearer_methods_supported: ["header"],
  resource_name: "OneCLI",
});

/**
 * The sign-in server's document (RFC 8414). The issuer is the MCP origin.
 * A client is known by its identity document, never by registering, and
 * proves itself with PKCE alone: no client has a secret here. Every answer
 * of the authorization endpoint names the issuer (RFC 9207).
 */
export const authorizationServerDocument = () => {
  const issuer = mcpOrigin();
  return {
    issuer,
    authorization_endpoint: `${issuer}${MCP_AUTHORIZE_PATH}`,
    token_endpoint: `${issuer}${MCP_TOKEN_PATH}`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
};

/**
 * The challenge of a call that is not let in (RFC 9728 §5.1): it names the
 * endpoint's document, where the app learns who signs it in. `refused`: the
 * call carried a token that does not work, which tells the app to sign in
 * again and not to send the same token (RFC 6750 §3.1).
 */
export const bearerChallenge = (
  vaultId: string | null,
  refused: boolean,
): string =>
  `Bearer ${refused ? 'error="invalid_token", ' : ""}resource_metadata="${protectedResourceUrl(vaultId)}"`;
