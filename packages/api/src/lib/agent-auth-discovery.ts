import { apiOrigin, appOrigin } from "./public-origins";

/**
 * How an agent with no credential finds its way in: the `auth.md` page, the
 * RFC 9728 protected resource metadata that points to it, and the
 * `WWW-Authenticate` header a 401 carries to point to that metadata.
 *
 * Every address comes from this instance's configured origins (env only),
 * never from the request, so a caller cannot choose what the page says.
 *
 * OneCLI follows the auth.md layout (https://github.com/workos/auth.md) but
 * not its registration endpoints yet: the metadata names no authorization
 * server, and the page says which registration types are not supported.
 */

export const AUTH_MD_PATH = "/auth.md";
export const PROTECTED_RESOURCE_PATH = "/.well-known/oauth-protected-resource";

/** The realm a 401's `WWW-Authenticate` names. */
const REALM = "OneCLI";

/** This instance's API origin, or null when its setting does not parse. */
const safeApiOrigin = (): string | null => {
  try {
    return apiOrigin();
  } catch {
    return null;
  }
};

/** Where `auth.md` is served on this instance, or null with no origin. */
export const authMdUrl = (): string | null => {
  const api = safeApiOrigin();
  return api === null ? null : `${api}${AUTH_MD_PATH}`;
};

/**
 * The `WWW-Authenticate` value of a 401 (RFC 6750, with RFC 9728's
 * `resource_metadata`). No `error` attribute: a missing credential and a
 * wrong one must read the same.
 */
export const wwwAuthenticate = (): string => {
  const api = safeApiOrigin();
  return api === null
    ? `Bearer realm="${REALM}"`
    : `Bearer realm="${REALM}", resource_metadata="${api}${PROTECTED_RESOURCE_PATH}"`;
};

/** The `Link` value of a 401: the page that says how to get a credential. */
export const authHelpLink = (): string | null => {
  const url = authMdUrl();
  return url === null ? null : `<${url}>; rel="help"`;
};

/**
 * RFC 9728 protected resource metadata for this API. `resource` is the
 * origin the document is served from, as §3.3 asks. No
 * `authorization_servers` yet: an agent registers with the steps in
 * `resource_documentation`, not through an OAuth authorization server.
 */
export const protectedResourceMetadata = (api: string) => ({
  resource: api,
  resource_name: REALM,
  resource_documentation: `${api}${AUTH_MD_PATH}`,
  bearer_methods_supported: ["header"],
});

export interface AuthMdOrigins {
  /** This instance's API origin. */
  api: string;
  /** This instance's dashboard origin, where a person approves. */
  app: string;
}

/** The configured origins `auth.md` is written for. */
export const authMdOrigins = (): AuthMdOrigins => ({
  api: apiOrigin(),
  app: appOrigin(),
});

/**
 * The `auth.md` page: how an agent with no credential gets one. In the
 * auth.md protocol's order, and honest about what OneCLI does not do yet.
 * It holds no secret and nothing about any organization.
 */
export const renderAuthMd = ({ api, app }: AuthMdOrigins): string =>
  [
    "# auth.md: get OneCLI access as an agent",
    "",
    "You are an agent. This page says how to get your own OneCLI credential.",
    "",
    "OneCLI gives agents access to APIs without handing them keys. A person",
    "keeps apps and keys in a vault. You connect to one vault, and the OneCLI",
    "gateway adds the credential to your calls on the way out.",
    "",
    "A person approves every new agent in their browser. There is no",
    "anonymous access and no way in without a person.",
    "",
    "This page follows the layout of the auth.md protocol",
    "(https://github.com/workos/auth.md). OneCLI does not implement that",
    "protocol's registration endpoints yet. Follow the steps below instead.",
    "",
    "## Service",
    "",
    `- API: ${api}`,
    `- Where your person approves you: ${app}/connect-agent`,
    "- Your credential: `oc_agent_...`. It is yours alone. Never print it,",
    "  log it or send it anywhere but OneCLI.",
    "- A managing key (`oc_key_...`) belongs to a person and manages their",
    "  vaults and agents. You never need one to call APIs.",
    "- Docs: https://onecli.sh/docs/llms.txt",
    "",
    "## Step 1: discover",
    "",
    "A call to the API with no valid credential answers 401 with:",
    "",
    "```http",
    "HTTP/1.1 401 Unauthorized",
    `WWW-Authenticate: Bearer realm="OneCLI", resource_metadata="${api}${PROTECTED_RESOURCE_PATH}"`,
    `Link: <${api}${AUTH_MD_PATH}>; rel="help"`,
    "```",
    "",
    `\`${api}${PROTECTED_RESOURCE_PATH}\` (RFC 9728) names no`,
    "authorization server yet. Its `resource_documentation` is this page.",
    "",
    "## Step 2: pick a way in",
    "",
    "1. **Your person gave you a connect command or token** (`oc_connect_...`).",
    "   Run `onecli connect <token>`. With no CLI:",
    `   \`curl -fsSL ${api}/v1/install/connect | sh -s -- <token>\`.`,
    "   You are done: skip to Step 6.",
    "2. **You have nothing.** Start a sign-up: Steps 3 to 5. With the CLI,",
    "   `onecli connect` with no token does Steps 3 to 5 for you.",
    "3. **You act for your person, managing their vaults and agents.** Run",
    "   `onecli login`. Your person approves in the browser, and the CLI keeps",
    "   a managing key. That does not connect you as an agent.",
    "",
    "Install the CLI: `curl -fsSL https://onecli.sh/cli/install | sh`.",
    "",
    "## Step 3: register",
    "",
    "No credential needed. Every field is optional.",
    "",
    "```http",
    `POST ${api}/v2/agent-signups`,
    "Content-Type: application/json",
    "",
    '{"name": "release-bot", "runtime": "linux", "kind": "claude"}',
    "```",
    "",
    "- `name`: 1 to 64 characters. Unset: the server picks one.",
    "- `runtime`: `docker`, `linux`, `macos` or `windows`. Default `linux`.",
    "- `kind`: which agent you are, such as `claude`, `codex` or `cursor`.",
    "",
    "Answer, 201:",
    "",
    "```json",
    "{",
    '  "id": "<sign-up id>",',
    '  "userCode": "KTRM-DQWX",',
    `  "verificationUrl": "${app}/connect-agent",`,
    '  "pollToken": "<keep this to yourself>",',
    '  "expiresAt": "<15 minutes from now>",',
    '  "interval": 5',
    "}",
    "```",
    "",
    "At most 10 sign-ups an hour from one address: a 429 carries",
    "`Retry-After`.",
    "",
    "## Step 4: your person approves",
    "",
    "Show your person `verificationUrl` and `userCode` together, in one",
    "message. They sign in (or create an account), type the code, pick a vault",
    "and approve. Never show them, or anyone, the `pollToken`.",
    "",
    "## Step 5: poll",
    "",
    "```http",
    `POST ${api}/v2/agent-signups/<id>/token`,
    "Content-Type: application/json",
    "",
    '{"pollToken": "<pollToken>"}',
    "```",
    "",
    "Send it every `interval` seconds until the answer is final:",
    "",
    "| Answer | Meaning | Do |",
    "| --- | --- | --- |",
    "| 400 `authorization_pending` | Not decided yet | Wait `interval`, poll again |",
    "| 400 `slow_down` | Too soon | The interval is 5 seconds longer now (`Retry-After`) |",
    "| 400 `access_denied` | Your person said no | Stop. Ask before you start again |",
    "| 400 `expired_token` | The sign-up is over | Start a new one at Step 3 |",
    "| 401 `unauthenticated` | Wrong id or poll token | Stop |",
    "| 200 | You are connected | Keep `credential`. It is shown once |",
    "",
    "The 200 answer holds your agent (`id`, `name`, `vaultId`, `expiresAt`),",
    "your `credential` and `gateway` (`address` and `scheme`).",
    "",
    "## Step 6: use your credential",
    "",
    "Keep it in `ONECLI_AGENT_CREDENTIAL`, readable only by you.",
    "",
    "- **The proxy.** Set `HTTPS_PROXY` to",
    "  `<gateway.scheme>://x:<credential>@<gateway.address>` and trust the",
    `  OneCLI certificate from \`${api}/v1/gateway/ca\`. Call APIs at their`,
    "  normal addresses and send no key: the gateway adds it.",
    "- **The address form.** With no proxy, call",
    "  `<gateway.scheme>://<gateway.address>/r/<host>/<path>` with",
    "  `Authorization: Bearer <credential>`. Only for a host your vault has",
    "  an item for.",
    "- **What you can use.** `GET /v2/agents/me`, `GET /v2/agents/me/items`",
    "  and `POST /v2/agents/me/check`, with `Authorization: Bearer <credential>`.",
    "",
    "With the CLI, `onecli connect` writes all of this to `agent.env`. Then",
    "`onecli status`, `onecli items` and `onecli check <METHOD> <URL>`.",
    `How to call APIs, and what to do when a call is held: ${api}/v2/skill`,
    "",
    "## Errors and revocation",
    "",
    "- A 401 with your credential means it no longer works: your person",
    "  disconnected you, or it reached its `expiresAt`. Do not retry with it.",
    "  Tell your person, and start again at Step 2 if they want you back.",
    "- Your person can disconnect you at any time. `onecli disconnect`",
    "  disconnects you yourself and deletes `agent.env`.",
    "- Your credential does not refresh. With no `expiresAt`, it works until",
    "  you are disconnected.",
    "",
    "## Not supported yet",
    "",
    "- The auth.md registration types `identity_assertion` (ID-JAG),",
    "  `service_auth` and `anonymous`.",
    "- An OAuth authorization server and token endpoint for agents.",
    "",
  ].join("\n");
