import { asRecord, isBareHostname } from "../../../lib/connection-display";
import { hostMatches } from "../../../lib/path-match";
import { getAppPermissionDefinitions } from "../../app-permissions";
import { allGroupTools, hostPatternsOf } from "../../app-permissions/types";

/**
 * The URL of a remote MCP server, as a person pastes it.
 *
 * The gateway reads the same URL from a connection's sealed credential
 * (`apps/gateway/crates/apps/src/remote_mcp.rs`, `McpServer::parse`) and
 * injects nothing for one it cannot read, so what is refused here is what
 * could never be served: anything but a plain `https://` URL on the default
 * port with a DNS host name.
 */

/** The provider id of every remote MCP connection. */
export const REMOTE_MCP_PROVIDER = "remote-mcp";

/** The key the URL is stored under, in the credential and the metadata. */
export const MCP_SERVER_URL_KEY = "mcp_server_url";

const MAX_URL_LENGTH = 2048;

export type McpServerUrl =
  | { ok: true; url: string; host: string }
  | { ok: false; reason: string };

/**
 * Read a pasted URL. The answer's `url` is the one spelling stored for a
 * server: lower-case host, no trailing slash.
 */
export const parseMcpServerUrl = (raw: string): McpServerUrl => {
  const text = raw.trim();
  if (!text || text.length > MAX_URL_LENGTH || !URL.canParse(text)) {
    return {
      ok: false,
      reason: "Enter the server's full URL, starting with https://",
    };
  }
  // Before the parser tidies it: a path written with dot segments or
  // escapes is not the path the person sees, so it is refused, not resolved.
  if (/\/\.{1,2}(?:[/?#]|$)|%|\\/.test(text.replace(/^https:\/\//i, ""))) {
    return { ok: false, reason: "The URL's path is not one OneCLI can match" };
  }
  const url = new URL(text);
  if (url.protocol !== "https:") {
    return { ok: false, reason: "The URL must start with https://" };
  }
  if (url.username || url.password) {
    return {
      ok: false,
      reason: "The URL must not hold a user name or password",
    };
  }
  if (url.port) {
    return { ok: false, reason: "The URL must not name a port" };
  }
  if (url.search || url.hash) {
    return { ok: false, reason: "The URL must not have a query or a fragment" };
  }
  const host = url.hostname.toLowerCase();
  if (
    !isBareHostname(host) ||
    // An IPv4 literal is all digits. A name's last label never is.
    /\.\d+$/.test(host) ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localhost") ||
    host.endsWith(".invalid")
  ) {
    return {
      ok: false,
      reason:
        "The URL must name a public server, not an address on this network",
    };
  }
  const path = url.pathname.replace(/\/+$/, "");
  // Read back by the gateway as a path pattern, where these have a meaning.
  if (/[*%]|\/\.{1,2}(\/|$)|\/\//.test(path)) {
    return { ok: false, reason: "The URL's path is not one OneCLI can match" };
  }
  return { ok: true, url: `https://${host}${path}`, host };
};

/**
 * The built-in app whose own hosts include `host`, if any. Such a server is
 * connected as that app, which knows its permissions.
 */
export const builtInAppForHost = (host: string): string | null => {
  for (const definition of getAppPermissionDefinitions()) {
    if (definition.provider === REMOTE_MCP_PROVIDER) continue;
    const covers = definition.groups.some((group) =>
      allGroupTools(group).some((tool) =>
        hostPatternsOf(tool).some((pattern) => hostMatches(host, pattern)),
      ),
    );
    if (covers) return definition.provider;
  }
  return null;
};

/** The server URL a connection's metadata names, when it is a string. */
export const mcpServerUrlOf = (metadata: unknown): string | null => {
  const url = asRecord(metadata)?.[MCP_SERVER_URL_KEY];
  return typeof url === "string" && url ? url : null;
};
