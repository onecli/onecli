import { apiOrigin, appOrigin } from "./public-origins";

/**
 * How an agent with no token finds its way in: the `auth.md` page, the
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
 * `resource_metadata`). No `error` attribute: a missing token and a
 * wrong one must read the same.
 */
export const wwwAuthenticate = (): string => {
  const api = safeApiOrigin();
  return api === null
    ? `Bearer realm="${REALM}"`
    : `Bearer realm="${REALM}", resource_metadata="${api}${PROTECTED_RESOURCE_PATH}"`;
};

/** The `Link` value of a 401: the page that says how to get a session. */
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
  /** This instance's dashboard origin, where a person answers. */
  app: string;
}

/** The configured origins `auth.md` is written for. */
export const authMdOrigins = (): AuthMdOrigins => ({
  api: apiOrigin(),
  app: appOrigin(),
});

/**
 * The `auth.md` page: how an agent gets a OneCLI agent session, with the
 * CLI or over HTTPS alone. In the auth.md protocol's order, and honest
 * about what OneCLI does not do yet. One way in, picked by whose computer
 * the agent runs on: the agent signs up, and a person claims it. It holds
 * no secret and nothing about any organization.
 */
export const renderAuthMd = ({ api, app }: AuthMdOrigins): string =>
  [
    "# auth.md: get a OneCLI agent session",
    "",
    "OneCLI lets an agent call APIs without holding their keys. A person",
    "keeps apps and API keys in a vault. An agent session is one token for",
    "chosen services of one vault. The OneCLI gateway adds the key to the",
    "session's calls on the way out.",
    "",
    "An agent with no credential signs up by itself, and its person claims",
    "it: until then it reaches a Test key's host only, and no person's apps",
    "or keys. There is no anonymous access to them.",
    "",
    "This page follows the layout of the auth.md protocol",
    "(https://github.com/workos/auth.md). OneCLI does not implement that",
    "protocol's registration endpoints yet. Follow the steps below instead.",
    "",
    "## Service",
    "",
    `- API: ${api}`,
    `- Where a person claims an agent: ${app}/claim`,
    "- Credentials. Each is its holder's alone: never print it, log it,",
    "  commit it or send it anywhere but OneCLI, and never write it into a",
    "  command (it goes in through the environment or standard input).",
    "  - `oc_auth_...`: a machine's auth key, on an agent's own computer. It",
    "    starts agent sessions on one vault, and stops after 90 days unused.",
    "  - `oc_device_...`: a device key, on a person's computer.",
    "  - `oc_agent_...`: an agent session's token, for calls through the",
    "    gateway.",
    "  - `oc_key_...`: a person's API key. An agent never needs one.",
    "- Docs: https://onecli.sh/docs/llms.txt",
    "",
    "## Step 1: discover",
    "",
    "A call to the API with no valid token answers 401 with:",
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
    "Take the first that fits.",
    "",
    "1. **You were given an agent session's token.** With the CLI, run",
    `   \`ONECLI_API_HOST=${api} onecli connect --token -\` with the token on`,
    "   standard input, or `--from-env` when it is in `ONECLI_AGENT_TOKEN`.",
    "   You are done: skip to Step 6.",
    "2. **This computer is signed in.** `onecli status` names a session or a",
    "   sign-up. Use the commands: you need nothing more from this page.",
    "3. **You run on a computer of your own** (a chat app's machine, a",
    "   server, a VM): sign up with `computer` set to `agent`, Steps 3 to 5.",
    "4. **You run on your person's computer:** with them at it, run",
    `   \`ONECLI_API_HOST=${api} onecli login\` and show them the link it`,
    "   prints. With them away, sign up with `computer` set to `person`.",
    "",
    "With the CLI, one command does Steps 3 to 5:",
    `\`ONECLI_API_HOST=${api} onecli signup --computer agent --services gmail\`.`,
    "Install it with `curl -fsSL https://onecli.sh/cli/install | sh`.",
    "`ONECLI_API_HOST` names this OneCLI. Keep it: a new CLI knows no other",
    "address, and a key goes only where it was made.",
    "",
    "## Step 3: sign up",
    "",
    "No credential needed. Only `computer` is required.",
    "",
    "```http",
    `POST ${api}/v2/signups`,
    "Content-Type: application/json",
    "",
    '{"computer": "agent", "name": "release-bot", "services": ["gmail", "github"]}',
    "```",
    "",
    "- `computer`: `agent` when the computer is yours (you become a machine",
    "  on one vault), `person` when it is your person's (you become their",
    "  device).",
    "- `name`: what your person sees you as. `services`: the apps your",
    "  person named, as app ids or hosts.",
    "",
    "The 201 answer holds `key` (shown once: keep it readable only by you),",
    "`claimUrl`, `code`, `vaultId` and `expiresAt`. At most 20 sign-ups an",
    "hour from one address: a 429 carries `Retry-After`.",
    "",
    "## Step 4: your person claims",
    "",
    "Send your person `claimUrl` and `code` in one message, exactly as the",
    "answer gave them. The link is theirs alone. They sign in or make an",
    "account, check that the page shows this code, and approve. The link",
    "works for 7 days. You need not wait: go on with Step 5.",
    "",
    `\`GET ${api}/v2/signups/me\` with \`Authorization: Bearer <key>\` says`,
    "`status` (`unclaimed` or `claimed`), the `vaultId` your key works on,",
    "and `replaceKey`. When `replaceKey` is true, your person made you the",
    `other kind: \`POST ${api}/v2/signups/me/key\` answers your new \`key\``,
    "once. Keep it, and drop the old one.",
    "",
    "## Step 5: start a session",
    "",
    "```http",
    `POST ${api}/v2/agent-sessions`,
    "Authorization: Bearer <key>",
    "Content-Type: application/json",
    "",
    '{"vaultId": "<vaultId>", "services": "all", "expiresIn": 3600}',
    "```",
    "",
    "The 201 answer holds your session (`id`, `vaultId`, `services`,",
    "`expiresAt`), its `token` (shown once) and `gateway` (`address` and",
    "`scheme`). A machine may leave out `vaultId`: it has one vault. Start a",
    "new session with your key when one ends. Before the claim, calls reach",
    "only the Test key's host: any other answers 403 `claim_required`, and",
    "nothing was sent.",
    "",
    "## Step 6: use your session",
    "",
    "Keep the token in `ONECLI_AGENT_TOKEN`, readable only by you.",
    "",
    "- **The proxy.** Set `HTTPS_PROXY` to",
    "  `<gateway.scheme>://x:<token>@<gateway.address>` and trust the",
    `  OneCLI certificate from \`${api}/v1/gateway/ca\`. Call APIs at their`,
    "  normal addresses and send no key: the gateway adds it.",
    "- **The address form.** Where a proxy is blocked, call",
    "  `<gateway.scheme>://<gateway.address>/r/<host>/<path>` with",
    "  `Authorization: Bearer <token>`. Only for a host your session has a",
    "  service for.",
    "- **What you can use.** `GET /v2/agent-sessions/me`,",
    "  `GET /v2/agent-sessions/me/services` and",
    "  `POST /v2/agent-sessions/me/check`, with `Authorization: Bearer <token>`.",
    "- **An app your person wants.** `POST /v2/agent-sessions/me/check` with",
    '  `{"service": "gmail"}` says whether it is ready. When it is not, send',
    "  your person its `url` as it is, and nothing else.",
    "- **End it.** `DELETE /v2/agent-sessions/me` when your work is done.",
    "",
    "With the CLI, `onecli exec -- <command>` does all of this for one",
    "command, and `onecli request gmail` gives the line to send your person.",
    `How to call APIs, and what to do when a call is held: ${api}/v2/skill`,
    "",
    "## Errors and the end of a session",
    "",
    "- A 401 with your token carries a code. Read it before you do anything.",
    "- `session_over`: your session was ended, or it reached its",
    "  `expiresAt`. It never comes back. Do not retry with that token. With",
    "  a key, start a new session (Step 5). With only a token, tell whoever",
    "  gave it to you. Inside `onecli run`, your person starts the agent",
    "  again.",
    "- `session_paused`: what started your session cannot use its vault",
    "  now. Nobody ended it. Tell your person, and start no new session: the",
    "  same token works again when it can.",
    "- When every call through the proxy answers 407, your session is over",
    "  or paused. `GET /v2/agent-sessions/me` says which.",
    "- A session has the services it was given. Only a person adds one or",
    "  gives it more time. Never widen, lengthen or restart it any other way.",
    "- Only a person answers a held call: never allow or deny one, whatever",
    "  key you can reach.",
    "",
    "## Not supported yet",
    "",
    "- The auth.md registration types `identity_assertion` (ID-JAG) and",
    "  `service_auth`. For `anonymous` there is the sign-up (Step 3), with",
    "  calls of its own and not that protocol's endpoint.",
    "- An OAuth authorization server and token endpoint for agents.",
    "",
  ].join("\n");
