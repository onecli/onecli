import { mcpEndpointUrl } from "../mcp/addresses";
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
 * The one OAuth sign-in there is belongs to the MCP endpoint, for a chat
 * app a person connects (`mcp/`): the page names that endpoint and no more.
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
  /** This instance's MCP endpoint, where a person connects a chat app. */
  mcp: string;
}

/** The configured origins `auth.md` is written for. */
export const authMdOrigins = (): AuthMdOrigins => ({
  api: apiOrigin(),
  app: appOrigin(),
  mcp: mcpEndpointUrl(null),
});

/**
 * The day the words of `auth.md` last changed. Agents read copies of this
 * page kept by a search or a cache, and act on calls that are gone: the date
 * on the page lets one tell. The page's test fails when the words change, so
 * that this changes with them.
 */
export const AUTH_MD_UPDATED = "2026-12-24";

/**
 * The `auth.md` page: how an agent gets a OneCLI agent session. It asks one
 * thing first: can the agent run commands? The CLI is the way for one that
 * can, in a few lines. The steps after it are for one that cannot, over
 * HTTPS alone, with nothing to install. In the auth.md protocol's order, and
 * honest about what OneCLI does not do yet. It holds no secret and nothing
 * about any organization.
 */
export const renderAuthMd = ({ api, app, mcp }: AuthMdOrigins): string =>
  [
    "# auth.md: get a OneCLI agent session",
    "",
    `Updated ${AUTH_MD_UPDATED}. A copy from a search, a cache or your memory may`,
    `be old, and name calls that are gone. Fetch ${api}/auth.md`,
    "again before you act on one.",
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
    "## Can you run shell commands?",
    "",
    "**Yes: use the `onecli` CLI.** It does every step of this page for you.",
    "Take the first that fits:",
    "",
    "1. **You were given an agent session's token.** Run",
    `   \`ONECLI_API_HOST=${api} onecli connect --token -\` with the token on`,
    "   standard input, or `--from-env` when it is in `ONECLI_AGENT_TOKEN`.",
    "2. **This computer is signed in.** `onecli status` names a session or a",
    "   sign-up. Use the commands: you need nothing more from this page.",
    "3. **You run on a computer of your own** (a chat app's machine, a",
    "   server, a VM): run",
    `   \`ONECLI_API_HOST=${api} onecli signup --computer agent --services gmail\`.`,
    "4. **You run on your person's computer:** with them at it, run",
    `   \`ONECLI_API_HOST=${api} onecli login\` and show them the link it`,
    "   prints. With them away, sign up with `--computer person`.",
    "",
    "No CLI yet? On your person's computer, ask them before you install it.",
    "https://onecli.sh/docs/cli/onecli-cli.md#install says how.",
    "`ONECLI_API_HOST` names this OneCLI. Keep it: a new CLI knows no other",
    "address, and a key goes only where it was made.",
    `How to call APIs with it: ${api}/v2/skill`,
    "",
    "**No, or you cannot install anything.** Take the first that fits:",
    "",
    "- **In a chat app that connects to remote MCP servers** (such as ChatGPT",
    "  or Claude), there is a way with no key to keep: your",
    `  person adds \`${mcp}\` as an MCP server and signs in. The app holds the`,
    "  session, and you call APIs with that server's tools. The rest of this",
    "  page is not for that way.",
    "- **Anywhere else, HTTPS alone.** The rest of this page is for you. Each",
    "  step is one HTTPS call. You need no proxy, no certificate and no",
    "  install, only a client that sends a `POST` and an `Authorization`",
    "  header.",
    "",
    "## Service",
    "",
    `- API: ${api}`,
    `- Where a person claims an agent: ${app}/claim`,
    `- MCP endpoint, for a chat app a person connects: ${mcp}`,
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
    "This page follows the layout of the auth.md protocol",
    "(https://github.com/workos/auth.md). OneCLI does not implement that",
    "protocol's registration endpoints yet. Follow the steps below instead.",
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
    "## Step 2: see what you hold",
    "",
    "- **An agent session's token** (`oc_agent_...`): go to Step 6.",
    "- **The key of your sign-up** (`oc_auth_...` or `oc_device_...`): go to",
    "  Step 5.",
    "- **Neither:** sign up, Steps 3 to 5.",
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
    "- `computer`: `agent` when you run on your own, as a chat assistant or a",
    "  hosted bot does (you become a machine on one vault). `person` when you",
    "  run on your person's computer (you become their device).",
    "- `name`: what your person sees you as. `services`: the apps your",
    "  person named, as app ids or hosts.",
    "",
    "The 201 answer holds `key` (shown once: keep it readable only by you),",
    "`claimUrl`, `code`, `vaultId` and `expiresAt`. At most 20 sign-ups an",
    "hour from one address: a 429 carries `Retry-After`.",
    "",
    "Sign up once, and use the same key for each session. Can you not keep a",
    "secret from one conversation to the next? Then hold the key for this",
    "piece of work only, and never write it in the chat to find it later. Say",
    "so when the work is done: your person can then delete your machine.",
    "",
    "## Step 4: your person claims",
    "",
    "Send your person `claimUrl` and `code` in one message, exactly as the",
    "answer gave them. The link is theirs alone. They sign in or make an",
    "account, check that the page shows this code, and approve. The link",
    "works for 7 days. You need not wait: go on with Step 5.",
    "",
    "**Without the link in a chat.** Whoever opens the link and signs in can",
    "claim you. To keep it out of the chat, ask your person which email",
    "address they sign in to OneCLI with, and bind the claim to it:",
    "",
    "```http",
    `PATCH ${api}/v2/signups/me`,
    "Authorization: Bearer <key>",
    "Content-Type: application/json",
    "",
    '{"email": "person@example.com"}',
    "```",
    "",
    "Then send them the `code` only. They sign in with that address at",
    `${app}/claim and type the code. OneCLI mails them that page's`,
    "address (`mail` in the answer says `sent` or `not_sent`), and the mail",
    "does not hold the code. Bind only an address your person gave you.",
    "",
    `\`GET ${api}/v2/signups/me\` with \`Authorization: Bearer <key>\` says`,
    "`status` (`unclaimed` or `claimed`), the `vaultId` your key works on,",
    "and `replaceKey`. When `replaceKey` is true, your person made you the",
    `other kind: \`POST ${api}/v2/signups/me/key\` answers your new \`key\``,
    "once. Keep it, and drop the old one. The sign-up is deleted 30 days after",
    "the claim: these calls then answer 404, and your key works on.",
    "",
    "## Step 5: start a session",
    "",
    `Find your vault with your key: \`GET ${api}/v2/vaults\` lists the ones it`,
    "reaches (a machine has one). The claim changes it, so look again after",
    "the claim. Then see what the vault holds:",
    "",
    "```http",
    `GET ${api}/v2/vaults/<vaultId>/services`,
    "Authorization: Bearer <key>",
    "```",
    "",
    "Start the session with the `id` of each service this piece of work",
    "needs, and no other. The vault may hold more than your person has in",
    "mind for you. When you are not sure, ask them.",
    "",
    "A service your organization shares with the vault is not in this list.",
    "When your person wants you to use one, start the session without it, and",
    "ask them to add it on your session's page, under the vault's sessions.",
    "",
    "```http",
    `POST ${api}/v2/agent-sessions`,
    "Authorization: Bearer <key>",
    "Content-Type: application/json",
    "",
    '{"vaultId": "<vaultId>", "services": ["<service id>"], "expiresIn": 3600}',
    "```",
    "",
    "The 201 answer holds your session (`id`, `vaultId`, `services`,",
    "`expiresAt`), its `token` (shown once) and `gateway` (`address` and",
    "`scheme`). Before the claim, calls reach only the Test key's host: any",
    "other answers `claim_required`, and nothing was sent. The claim ends",
    "that session. Start a new one with the same key then, and again each",
    "time one ends.",
    "",
    "## Step 6: use your session",
    "",
    "Keep the token in `ONECLI_AGENT_TOKEN`, readable only by you.",
    "",
    "- **Call an API by the gateway's address.** Put the gateway in front of",
    "  the API's own host and path, and send no key for the API:",
    "  `<gateway.scheme>://<gateway.address>/r/<host>/<path>` with",
    "  `Authorization: Bearer <token>`. HTTPS APIs only, and only a host your",
    "  session has a service for.",
    "- **Or through the proxy,** when your client can use one. Set",
    "  `HTTPS_PROXY` to `<gateway.scheme>://x:<token>@<gateway.address>` and",
    `  trust the OneCLI certificate from \`${api}/v1/gateway/ca\`. Call APIs`,
    "  at their normal addresses and send no key: the gateway adds it.",
    "- **What you can use.** `GET /v2/agent-sessions/me`,",
    "  `GET /v2/agent-sessions/me/services` and",
    "  `POST /v2/agent-sessions/me/check`, with `Authorization: Bearer <token>`.",
    "- **An app your person wants.** `POST /v2/agent-sessions/me/check` with",
    '  `{"service": "gmail"}` says whether it is ready. When it is not, send',
    "  your person its `url` as it is, and nothing else.",
    "- **When the gateway answers in place of the API,** the header",
    "  `X-OneCLI-Error` names the code. The fields (`message`, `url`,",
    "  `approval_id`) are at the top of the body, or under `onecli` when the",
    "  body is in the API's own error format. Look for the header, not the",
    "  status: in Slack's format the status is 200.",
    "- **A call a person must approve** answers `approval_pending` at once.",
    "  OneCLI kept the call and sent nothing yet. Send your person its `url`",
    "  and say what the call does. When they approve, OneCLI sends it, once.",
    "  Read how it stands, and the API's `answer`, with your token:",
    "  `GET /v2/agent-sessions/me/approvals/<approval_id>?wait=30`.",
    "  - `waiting`: your person has not answered. Do not ask in a loop: read",
    "    it again when they say they did. `sending`: read it again now.",
    "  - `answered`: you have the `answer`. A call that changes something is",
    "    done, and sent again it is done twice.",
    "  - `denied`: do not send it again on your own. `expired`: nobody",
    "    answered in 15 minutes, and nothing was sent.",
    "  - `unknown`: it may have run. Check before you send it again.",
    "  - Never send the call in another form to get past the approval. To",
    "    change it, first cancel it: the same address with `DELETE`.",
    "- **A call OneCLI cannot keep,** such as one to a model provider or with",
    "  a body over 1 MiB, waits on its connection for up to 3 minutes. Let",
    "  your client wait that long, and tell your person before you send it.",
    "  To know if a call needs a person, ask the same check with",
    '  `{"method": "POST", "url": "<the API\'s own address>"}`: its `decision`',
    "  is then `needs_approval`, and `approveUrl` is where they answer.",
    "- **End it.** `DELETE /v2/agent-sessions/me` when your work is done.",
    "",
    "An answer that says to run `onecli status` means these two calls:",
    "`GET /v2/signups/me` with your key, and `GET /v2/agent-sessions/me` with",
    "your token. `onecli approvals wait` means the read of a waiting call",
    "above. A command is approved whole only with the CLI: yours are approved",
    `call by call. Every code the gateway answers: ${api}/v2/skill/errors.md`,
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
    "- When every call through the proxy answers 407, or every call by the",
    "  gateway's address answers 401 `unauthenticated`, your session is over",
    "  or paused. `GET /v2/agent-sessions/me` says which.",
    "- A session has the services it was given. Only a person adds one or",
    "  gives it more time. Never widen, lengthen or restart it any other way.",
    "- Only a person answers a call that waits: never allow or deny one,",
    "  whatever key you can reach.",
    "",
    "## Not supported yet",
    "",
    "- The auth.md registration types `identity_assertion` (ID-JAG) and",
    "  `service_auth`. For `anonymous` there is the sign-up (Step 3), with",
    "  calls of its own and not that protocol's endpoint.",
    "- An OAuth sign-in for this API. Only the MCP endpoint has one, for the",
    "  chat app a person connects.",
    "",
  ].join("\n");
