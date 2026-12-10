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
 * The `auth.md` page: how an agent with no token gets an agent session. In
 * the auth.md protocol's order, and honest about what OneCLI does not do
 * yet. It holds no secret and nothing about any organization.
 */
export const renderAuthMd = ({ api, app }: AuthMdOrigins): string =>
  [
    "# auth.md: get a OneCLI agent session",
    "",
    "You are an agent. This page says how to get an agent session.",
    "",
    "OneCLI lets agents call APIs without holding keys. A person keeps apps",
    "and keys in a vault, as services. An agent session is one token for",
    "chosen services of one vault, with an end. The OneCLI gateway adds the",
    "key to your calls on the way out.",
    "",
    "A person approves every new agent session in their browser. There is no",
    "anonymous access and no way in without a person.",
    "",
    "This page follows the layout of the auth.md protocol",
    "(https://github.com/workos/auth.md). OneCLI does not implement that",
    "protocol's registration endpoints yet. Follow the steps below instead.",
    "",
    "## Service",
    "",
    `- API: ${api}`,
    `- Where your person answers you: ${app}/start-session`,
    "- Your token: `oc_agent_...`. It is yours alone. Never print it, log",
    "  it, commit it or send it anywhere but OneCLI. Never write it into a",
    "  command: it goes in through the environment or standard input.",
    "- An API key (`oc_key_...`) belongs to a person, and an auth key",
    "  (`oc_auth_...`) to an identity, such as a computer. You never need",
    "  either to call APIs. Never read, print or pass on a stored one, and",
    "  never call the API with it yourself.",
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
    "1. **`ONECLI_AGENT_TOKEN` is set where you run.** Run",
    `   \`ONECLI_API_HOST=${api} onecli connect --from-env\`, as it is. With`,
    "   no CLI, run this one line, as it is:",
    "",
    "   ```sh",
    `   s=$(env -u CURL_CA_BUNDLE -u SSL_CERT_FILE curl --noproxy '*' -fsSL ${api}/v1/install/connect) && printf %s "$s" | sh`,
    "   ```",
    "",
    "   It fetches the whole script before it runs any of it, and it goes",
    "   straight to OneCLI, not through proxy settings that are not ready",
    "   yet. Both read the token from that variable. Neither takes it as an",
    "   argument. You are done: skip to Step 6.",
    "2. **You have nothing.** Ask a person to start a session: Steps 3 to 5.",
    `   With the CLI, \`ONECLI_API_HOST=${api} onecli connect\` does Steps 3`,
    "   to 5 for you.",
    "3. **Your person ran `onecli login` on this computer, their own.**",
    "   `onecli status`, `onecli services`, `onecli check` and `onecli exec`",
    "   use a session the CLI starts with their sign-in. Use the commands. You",
    "   need nothing more from this page.",
    "4. **Your person asked you, in so many words, to manage OneCLI for",
    "   them.** Run `onecli login`. Your person approves in the browser, and",
    "   the CLI keeps an API key of theirs and an auth key for this computer.",
    "   Neither is an agent session. Never use them to give yourself or",
    "   another agent what nobody asked you to give.",
    "",
    "Install the CLI: `curl -fsSL https://onecli.sh/cli/install | sh`.",
    "`ONECLI_API_HOST` in the lines above names this OneCLI. Keep it: a new",
    "CLI knows no other address, and a token goes only where it was made.",
    "After `connect`, the CLI reads the address from `agent.env`.",
    "",
    "## Step 3: ask",
    "",
    "No token needed. Every field is optional.",
    "",
    "```http",
    `POST ${api}/v2/agent-session-requests`,
    "Content-Type: application/json",
    "",
    '{"name": "release-bot", "runtime": "linux", "kind": "claude"}',
    "```",
    "",
    "- `name`: 1 to 64 characters. Unset: the server picks one. Your person may",
    "  change it: two sessions on one vault that are not over (live or paused)",
    "  cannot share a name.",
    "- `runtime`: what you run on, a short lowercase label such as `docker`",
    "  or `macos`. Your person sees it. It never decides access.",
    "- `kind`: which agent you are, such as `claude`, `codex` or `cursor`.",
    "",
    "Answer, 201:",
    "",
    "```json",
    "{",
    '  "id": "<request id>",',
    '  "userCode": "KTRM-DQWX",',
    `  "verificationUrl": "${app}/start-session?code=KTRM-DQWX",`,
    '  "pollToken": "<keep this to yourself>",',
    '  "expiresAt": "<15 minutes from now>",',
    '  "interval": 5',
    "}",
    "```",
    "",
    "At most 60 requests an hour from one address: a 429 carries",
    "`Retry-After`, and says how long to wait.",
    "",
    "## Step 4: your person answers",
    "",
    "Show your person `verificationUrl` and `userCode` together, in one",
    "message, exactly as the answer gave them. They sign in (or create an",
    "account), check that the page shows this code (or type it, if they",
    "opened the page without the link), pick the vault, the services and the",
    "end, and approve. If the page shows another code, they should not go",
    "on. Never show them, or anyone, the `pollToken`.",
    "",
    "## Step 5: poll",
    "",
    "```http",
    `POST ${api}/v2/agent-session-requests/<id>/token`,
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
    "| 400 `access_denied` with `details` | Your person approved, and the session could not be started. `details[0].issue` says why | Tell your person why, then start a new request |",
    "| 400 `expired_token` | Nobody answered in time, or the session was already collected | Stop. Ask before you start again |",
    "| 401 `unauthenticated` | Wrong id or poll token, or the request ended and was deleted | Stop. Ask before you start again |",
    "| 429 `rate_limited` | Too many calls from your address | Wait `Retry-After` seconds (60 at most on a poll), then poll again with the same `pollToken`. On the first call it can be up to an hour |",
    "| 200 | Your session is started | Keep `token`. It is shown once |",
    "",
    "The 200 answer holds your session (`id`, `name`, `vaultId`, `services`,",
    "`expiresAt`), your `token` and `gateway` (`address` and `scheme`).",
    "Your session starts when you collect it, with this 200. It comes once: a",
    "poll after it answers `expired_token`, so keep the token.",
    "",
    "## Step 6: use your session",
    "",
    "Keep the token in `ONECLI_AGENT_TOKEN`, readable only by you.",
    "",
    "- **The proxy.** Set `HTTPS_PROXY` to",
    "  `<gateway.scheme>://x:<token>@<gateway.address>` and trust the",
    `  OneCLI certificate from \`${api}/v1/gateway/ca\`. Call APIs at their`,
    "  normal addresses and send no key: the gateway adds it.",
    "- **The address form.** With no proxy, call",
    "  `<gateway.scheme>://<gateway.address>/r/<host>/<path>` with",
    "  `Authorization: Bearer <token>`. Only for a host your session has a",
    "  service for.",
    "- **What you can use.** `GET /v2/agent-sessions/me`,",
    "  `GET /v2/agent-sessions/me/services` and",
    "  `POST /v2/agent-sessions/me/check`, with `Authorization: Bearer <token>`.",
    "- **Ask for a service, or for more time.** `POST /v2/access-requests`",
    '  with `{"service": "<id, app or host>"}` or `{"moreSeconds": 3600}`, and',
    "  a `reason` your person can judge. Ask only for what the task needs.",
    "  Show your person the answer's `url`, unchanged, and read",
    "  `GET /v2/access-requests/<id>` until its `status` is `allowed`,",
    "  `denied` or `expired`. Denied or expired is an answer: do not ask again",
    "  unless your person tells you to.",
    "- **End it.** `DELETE /v2/agent-sessions/me` when your work is done.",
    "",
    "With the CLI, `onecli connect` writes all of this to `agent.env`. Then",
    "`onecli status`, `onecli services`, `onecli check <METHOD> <URL>`,",
    "`onecli request <service>` and `onecli disconnect`.",
    `How to call APIs, and what to do when a call is held: ${api}/v2/skill`,
    "",
    "## Errors and the end of a session",
    "",
    "- A 401 with your token carries a code. Read it before you do anything.",
    "- `session_over`: a person ended your session, or it reached its",
    "  `expiresAt`. It never comes back. Do not retry with that token. Tell",
    "  your person, and start again at Step 2 if they want you back. Inside",
    "  `onecli run`, they start the agent again instead.",
    "- `session_paused`: what started your session cannot use its vault",
    "  now. Nobody ended it. Tell your person, and start no new session: the",
    "  same token works again when it can.",
    "- When every call through the proxy answers 407, your session is over",
    "  or paused. `GET /v2/agent-sessions/me` says which.",
    "- Your token does not refresh. With no `expiresAt`, it works until the",
    "  session is ended. A person can end it at any time.",
    "- A session you hold a token for is fixed by what started it. For a",
    "  service or more time, you ask and wait. Never widen, lengthen or",
    "  restart it any other way.",
    "- Only a person answers an access request or a held call: never allow",
    "  or deny one, whatever key you can reach.",
    "",
    "## Not supported yet",
    "",
    "- The auth.md registration types `identity_assertion` (ID-JAG),",
    "  `service_auth` and `anonymous`.",
    "- An OAuth authorization server and token endpoint for agents.",
    "",
  ].join("\n");
