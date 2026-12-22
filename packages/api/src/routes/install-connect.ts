import { Hono } from "hono";
import { agentGateway } from "../lib/agent-gateway";
import type { AgentGateway } from "../lib/agent-gateway";
import { buildCapability } from "../lib/build-capabilities";
import { getSelfUrl } from "../providers";

/**
 * `GET /v1/install/connect`: the script that sets up a place which already
 * holds an agent session's token. It is the script form of
 * `onecli connect --from-env`, for a sandbox with no CLI in it.
 *
 * The script needs `sh` and `curl` and nothing else. It is the same for
 * every caller and holds no secret. It takes no arguments: the token is
 * read from `ONECLI_AGENT_TOKEN` in its environment, never from the command
 * line, and anything not shaped `oc_agent_...` is refused. What the script
 * writes is `agent.env`, mode 0600, with the token under its own name
 * (`ONECLI_AGENT_TOKEN`, which the CLI and the SDK read) and inside the
 * proxy URL.
 *
 * Trust is two files beside agent.env, as the CLI writes them
 * (internal/sessionenv): `gateway-ca.pem`, the gateway's CA alone, for
 * NODE_EXTRA_CA_CERTS (which adds to Node's roots); and `ca-bundle.pem`,
 * the system roots then the gateway's CA, for every setting that REPLACES
 * a trust store (SSL_CERT_FILE, CURL_CA_BUNDLE, REQUESTS_CA_BUNDLE,
 * GIT_SSL_CAINFO, PGSSLROOTCERT, AWS_CA_BUNDLE, DENO_CERT: the names the
 * SDKs' session env writes, one list for the three clients). Over an `https://` proxy the client checks
 * the gateway's own certificate (a public one on hosted) on the proxy hop,
 * and the agent may call hosts past the proxy too, so the CA alone is not
 * enough. With no system roots the script stops before anything is written.
 *
 * `agent.env` is sourced by a shell, so every value put in it is checked
 * against a strict set of characters first: here for what is baked in, and
 * in the script for the token and the folder. Last in it are the git and gh
 * settings ({@link GIT_CONFIG_LINES}), fixed text a test holds to the same
 * characters.
 */

export interface ConnectScriptInput {
  /** The api's own origin, as this deployment is reached. */
  apiUrl: string;
  /** Where an agent reaches the gateway. */
  gateway: AgentGateway;
  /**
   * Where the system's root certificates may be, tried in order. Tests
   * name their own; the served script always uses {@link SYSTEM_ROOTS}.
   */
  systemRoots?: readonly string[];
  /**
   * NO_PROXY names the api host whatever it is, so the agent's own calls to
   * this api skip the gateway. Off: only a private, loopback or single-label
   * api host is named.
   */
  apiSkipsGateway: boolean;
}

/** The same places, in the same order, as the CLI (sessionenv). */
export const SYSTEM_ROOTS = [
  "/etc/ssl/cert.pem", // macOS, Alpine
  "/etc/ssl/certs/ca-certificates.crt", // Debian, Ubuntu, Arch
  "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem", // RHEL family
  "/etc/pki/tls/certs/ca-bundle.crt", // RHEL family
  "/etc/ssl/ca-bundle.pem", // openSUSE
] as const;

const ROOTS_PATH_PATTERN = /^\/[A-Za-z0-9._/-]+$/;

const API_URL_PATTERN =
  /^https?:\/\/[A-Za-z0-9._-]+(:\d+)?(\/[A-Za-z0-9._/-]*)?$/;
const ADDRESS_PATTERN = /^[A-Za-z0-9.-]+:\d+$/;

/**
 * What git and gh need to go through the gateway, written last into
 * agent.env. The same text and values as the CLI (internal/sessionenv), and
 * the values the SDKs' session env gives a fresh sandbox.
 *
 * - gh refuses to call without a token of its own. `GH_TOKEN` is a
 *   placeholder the gateway replaces with the session's credential.
 * - GitHub's SSH addresses become https ones ({@link GIT_REWRITES}): SSH
 *   never reaches the gateway, and an agent holds no SSH key. Only the
 *   address changes, so an https remote works as before.
 */
export const GH_TOKEN_PLACEHOLDER = "onecli-gateway-placeholder";

/** Each rewrite as git's setting and its value, in order. */
export const GIT_REWRITES: readonly (readonly [string, string])[] = [
  ["url.https://github.com/.insteadOf", "git@github.com:"],
  ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
  ["url.https://gist.github.com/.insteadOf", "git@gist.github.com:"],
  ["url.https://gist.github.com/.insteadOf", "ssh://git@gist.github.com/"],
];

/**
 * The lines of agent.env that give git {@link GIT_REWRITES} through its
 * environment (`GIT_CONFIG_COUNT`, `_KEY_n`, `_VALUE_n`, git 2.31 and
 * later). A shell may already pass settings this way, such as a
 * container's `safe.directory`, so the rewrites go after them. A shell
 * started from one that read the file has them already, and
 * `ONECLI_GIT_CONFIG_AT` (where they start) tells it to add nothing. A
 * count that is not 1 to 999 is taken as none.
 */
export const GIT_CONFIG_LINES: readonly string[] = [
  "# git: GitHub's SSH addresses become https (git 2.31 and later), after any",
  "# GIT_CONFIG_* settings this shell already has. Added once: a shell started",
  "# from this one already has them.",
  'if [ -z "${ONECLI_GIT_CONFIG_AT-}" ]; then',
  "  case ${GIT_CONFIG_COUNT-} in",
  "    [1-9] | [1-9][0-9] | [1-9][0-9][0-9]) ONECLI_GIT_CONFIG_AT=$GIT_CONFIG_COUNT ;;",
  "    *) ONECLI_GIT_CONFIG_AT=0 ;;",
  "  esac",
  "  export ONECLI_GIT_CONFIG_AT",
  ...GIT_REWRITES.flatMap(([key, value], i) => [
    `  export "GIT_CONFIG_KEY_$((ONECLI_GIT_CONFIG_AT + ${i}))=${key}"`,
    `  export "GIT_CONFIG_VALUE_$((ONECLI_GIT_CONFIG_AT + ${i}))=${value}"`,
  ]),
  `  export GIT_CONFIG_COUNT=$((ONECLI_GIT_CONFIG_AT + ${GIT_REWRITES.length}))`,
  "fi",
];

/**
 * The script's text. Throws when a value to bake in is not plainly safe
 * inside single quotes: a script with a broken quote is never served.
 */
export const buildConnectScript = (input: ConnectScriptInput): string => {
  const apiUrl = input.apiUrl.replace(/\/+$/, "");
  if (!API_URL_PATTERN.test(apiUrl)) {
    throw new Error("connect script: the api url is not a plain http(s) url");
  }
  if (!ADDRESS_PATTERN.test(input.gateway.address)) {
    throw new Error("connect script: the gateway address is not host:port");
  }
  if (input.gateway.scheme !== "http" && input.gateway.scheme !== "https") {
    throw new Error("connect script: the gateway scheme is not http or https");
  }
  const systemRoots = input.systemRoots ?? SYSTEM_ROOTS;
  if (!systemRoots.every((path) => ROOTS_PATH_PATTERN.test(path))) {
    throw new Error("connect script: a system roots path is not plain");
  }
  const namedHosts = input.apiSkipsGateway
    ? `# the gateway, which refuses private addresses. The api host is always
# added, whatever its name.`
    : `# the gateway, which refuses private addresses. Only a private address, a
# single-label name or host.docker.internal is added: a public api host
# leaves agent.env exactly as it was.`;
  const anyHost = input.apiSkipsGateway ? "\n  *) ADD_API_HOST=true ;;" : "";
  return `#!/bin/sh
# OneCLI: set up this place for the agent session whose token it holds.
#   ONECLI_AGENT_TOKEN=<the session's token> sh
# Takes no arguments. Needs sh and curl. Writes agent.env (mode 0600).
# ONECLI_AGENT_SESSION_ID and ONECLI_VAULT_ID, when both are set, are written
# into it too.
# ONECLI_HOME names the folder for agent.env. ONECLI_PROFILE names the file
# that gets the one line which reads it in a new shell.
set -eu

ONECLI_API_HOST='${apiUrl}'
ADDRESS='${input.gateway.address}'
SCHEME='${input.gateway.scheme}'

say() { printf '%s\\n' "$*"; }
fail() { printf '%s\\n' "onecli: $*" >&2; exit 1; }

# No argument is printed back: one may be a token given the wrong way.
[ "$#" -eq 0 ] ||
  fail "This script takes no arguments. Put the session's token in ONECLI_AGENT_TOKEN."

command -v curl >/dev/null 2>&1 || fail "curl is needed and was not found."

# Only letters, digits and underscores: the token goes into a file a shell
# reads.
plain() {
  case "$1" in
    "" | *[!A-Za-z0-9_]*) return 1 ;;
  esac
  return 0
}

# The token comes from the environment, never from the command line.
TOKEN=\${ONECLI_AGENT_TOKEN:-}
[ -n "$TOKEN" ] ||
  fail "ONECLI_AGENT_TOKEN is not set. Put the agent session's token in it and run again."
case "$TOKEN" in
  oc_agent_*) ;;
  *) fail "ONECLI_AGENT_TOKEN does not hold an agent session's token." ;;
esac
plain "$TOKEN" || fail "ONECLI_AGENT_TOKEN does not hold an agent session's token."

# The session's id and its vault's id, when the caller has them: the CLI and
# the SDKs write both, and "onecli disconnect" names the session by its id.
# Both or neither, and only plain ids: they go into a file a shell reads.
# Nothing here checks that they are this token's. A shell that read another
# session's agent.env hands on that session's ids, and disconnect's answer
# then names the wrong session. Nothing acts on either id.
plain_id() {
  case "$1" in
    "" | *[!A-Za-z0-9_-]*) return 1 ;;
  esac
  [ "\${#1}" -le 64 ]
}
SESSION_ID=\${ONECLI_AGENT_SESSION_ID:-}
VAULT_ID=\${ONECLI_VAULT_ID:-}
if [ -n "$SESSION_ID" ] || [ -n "$VAULT_ID" ]; then
  [ -n "$SESSION_ID" ] && [ -n "$VAULT_ID" ] ||
    fail "ONECLI_AGENT_SESSION_ID and ONECLI_VAULT_ID go together. Set both, or neither."
  plain_id "$SESSION_ID" || fail "ONECLI_AGENT_SESSION_ID does not hold an id."
  plain_id "$VAULT_ID" || fail "ONECLI_VAULT_ID does not hold an id."
fi

# Where the state lives.
ONECLI_HOME=\${ONECLI_HOME:-}
if [ -n "$ONECLI_HOME" ]; then
  DIR="$ONECLI_HOME"
elif [ "$(id -u)" = "0" ]; then
  DIR="/etc/onecli"
else
  DIR="$HOME/.config/onecli"
fi
case "$DIR" in
  /*) ;;
  *) fail "The folder for agent.env must be an absolute path." ;;
esac
case "$DIR" in
  *[!A-Za-z0-9._/-]*)
    fail "The folder for agent.env has a character that is not safe to write."
    ;;
esac
ENV_FILE="$DIR/agent.env"
CA_FILE="$DIR/gateway-ca.pem"
BUNDLE_FILE="$DIR/ca-bundle.pem"

# A shell that read agent.env trusts the files written here. The call
# below goes straight to the api, past the gateway, so it must not be held
# to them. A bundle of the person's own is left as it is.
if [ "\${CURL_CA_BUNDLE:-}" = "$CA_FILE" ]; then unset CURL_CA_BUNDLE; fi
if [ "\${SSL_CERT_FILE:-}" = "$CA_FILE" ]; then unset SSL_CERT_FILE; fi
if [ "\${CURL_CA_BUNDLE:-}" = "$BUNDLE_FILE" ]; then unset CURL_CA_BUNDLE; fi
if [ "\${SSL_CERT_FILE:-}" = "$BUNDLE_FILE" ]; then unset SSL_CERT_FILE; fi

# The system's root certificates: the first of the CLI's places that holds
# a certificate. Never SSL_CERT_FILE: in a shell that read agent.env that
# is the bundle written here. None found: stop before anything is written.
ROOTS=""
for f in ${systemRoots.map((path) => `'${path}'`).join(" ")}; do
  if [ -f "$f" ] && grep -q '^-----BEGIN CERTIFICATE-----' "$f" 2>/dev/null; then
    ROOTS="$f"
    break
  fi
done
[ -n "$ROOTS" ] ||
  fail "No system root certificates were found (looked in ${systemRoots.join(", ")}). Install ca-certificates and run again."

# Whether this is a container. ONECLI_RUNTIME=docker|linux|macos|windows
# overrides the guess.
RUNTIME=other
if [ -f /.dockerenv ] || grep -qE 'docker|containerd|kubepods' /proc/1/cgroup 2>/dev/null; then
  RUNTIME=docker
fi
case "\${ONECLI_RUNTIME:-}" in
  docker | linux | macos | windows) RUNTIME="$ONECLI_RUNTIME" ;;
esac

# Inside a container, this machine's own loopback is the container's, not
# the host's. A loopback install is reached through host.docker.internal,
# when the container can resolve it.
VIA_HOST=false
if [ "$RUNTIME" = docker ]; then
  case "$ONECLI_API_HOST" in
    http://127.0.0.1:* | http://localhost:* | http://\\[::1\\]:* | https://127.0.0.1:* | https://localhost:* | https://\\[::1\\]:*)
      if getent hosts host.docker.internal >/dev/null 2>&1; then
        VIA_HOST=true
        ONECLI_API_HOST=$(printf '%s' "$ONECLI_API_HOST" | sed -E 's#//(127\\.0\\.0\\.1|localhost|\\[::1\\])#//host.docker.internal#')
      else
        say "This container cannot reach OneCLI on the host. Start it with --add-host=host.docker.internal:host-gateway and run this again."
      fi
      ;;
  esac
fi

# The session's own calls to a self-hosted api go straight to it, not through
${namedHosts}
NO_PROXY_LIST="localhost,127.0.0.1"
case "$ONECLI_API_HOST" in
  *://\\[*) API_HOST_ONLY="" ;;
  *)
    API_HOST_ONLY=\${ONECLI_API_HOST#*://}
    API_HOST_ONLY=\${API_HOST_ONLY%%/*}
    API_HOST_ONLY=\${API_HOST_ONLY%%:*}
    ;;
esac
ADD_API_HOST=false
case "$API_HOST_ONLY" in
  "" | localhost | 127.0.0.1) ;;
  *[!A-Za-z0-9.-]*) fail "The api's address is not a plain host name." ;;
  host.docker.internal) ADD_API_HOST=true ;;${anyHost}
  *.*[!0-9.]* | *[!0-9.]*.*) ;;
  *.*)
    case "$API_HOST_ONLY" in
      127.* | 10.* | 192.168.* | 169.254.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].*) ADD_API_HOST=true ;;
      100.6[4-9].* | 100.[7-9][0-9].* | 100.1[01][0-9].* | 100.12[0-7].*) ADD_API_HOST=true ;;
    esac
    ;;
  *) ADD_API_HOST=true ;;
esac
if [ "$ADD_API_HOST" = true ]; then
  NO_PROXY_LIST="$NO_PROXY_LIST,$API_HOST_ONLY"
fi

umask 077
mkdir -p "$DIR"
# Others must not be able to swap a file in here: the bundle is trusted by
# every TLS client in the agent's shell. A linked folder is judged by
# what it points at.
case "$(ls -ldL "$DIR" | cut -c1-10)" in
  ?????w???? | ????????w?) DIR_OPEN=true ;;
  *) DIR_OPEN=false ;;
esac
if [ "$DIR_OPEN" = true ]; then
  fail "$DIR can be written by others. Make it 0700 (chmod 700 $DIR) and run again."
fi

# The two files below are written under a fixed name first. Whatever sits at
# that name is removed, and from here a new file is only ever made, never
# written through: a link planted there cannot carry the token away.
rm -f "$CA_FILE.new" "$BUNDLE_FILE.new" "$ENV_FILE.new"
set -C

# The gateway's certificate first: with none, nothing is written.
curl --noproxy '*' -fsS "$ONECLI_API_HOST/v1/gateway/ca" >"$CA_FILE.new" ||
  fail "Could not fetch the gateway's certificate from $ONECLI_API_HOST."
if ! head -n 1 "$CA_FILE.new" | grep -q '^-----BEGIN CERTIFICATE-----'; then
  rm -f "$CA_FILE.new"
  fail "The gateway's certificate did not look like one."
fi
chmod 644 "$CA_FILE.new"
# The bundle: system roots first, a newline, then the gateway's CA.
{ cat "$ROOTS"; printf '\n'; cat "$CA_FILE.new"; } >"$BUNDLE_FILE.new" ||
  fail "Could not write $BUNDLE_FILE."
chmod 644 "$BUNDLE_FILE.new"
mv "$CA_FILE.new" "$CA_FILE"
mv "$BUNDLE_FILE.new" "$BUNDLE_FILE"

if [ "$VIA_HOST" = true ]; then
  case "$ADDRESS" in
    127.0.0.1:* | localhost:*) ADDRESS="host.docker.internal:\${ADDRESS#*:}" ;;
  esac
fi

PROXY="$SCHEME://x:$TOKEN@$ADDRESS"
{
  say "# Written by the OneCLI connect script. Holds this agent session's token."
  if [ -n "$SESSION_ID" ]; then
    say "export ONECLI_AGENT_SESSION_ID='$SESSION_ID'"
    say "export ONECLI_VAULT_ID='$VAULT_ID'"
  fi
  # The name the CLI and the SDK read the token from.
  say "export ONECLI_AGENT_TOKEN='$TOKEN'"
  # The api the session is on. The CLI and the SDK default to the hosted
  # one, so without this a session of any other install calls the wrong
  # server.
  say "export ONECLI_API_HOST='$ONECLI_API_HOST'"
  say "export HTTPS_PROXY='$PROXY'"
  say "export HTTP_PROXY='$PROXY'"
  say "export https_proxy='$PROXY'"
  say "export http_proxy='$PROXY'"
  say "export NO_PROXY='$NO_PROXY_LIST'"
  say "export no_proxy='$NO_PROXY_LIST'"
  say "export NODE_EXTRA_CA_CERTS='$CA_FILE'"
  say "export NODE_USE_ENV_PROXY='1'"
  say "export SSL_CERT_FILE='$BUNDLE_FILE'"
  say "export CURL_CA_BUNDLE='$BUNDLE_FILE'"
  say "export REQUESTS_CA_BUNDLE='$BUNDLE_FILE'"
  say "export GIT_SSL_CAINFO='$BUNDLE_FILE'"
  say "export PGSSLROOTCERT='$BUNDLE_FILE'"
  say "export AWS_CA_BUNDLE='$BUNDLE_FILE'"
  say "export DENO_CERT='$BUNDLE_FILE'"
  say "export GH_TOKEN='${GH_TOKEN_PLACEHOLDER}'"
  cat <<'ONECLI_GIT'
${GIT_CONFIG_LINES.join("\n")}
ONECLI_GIT
} >"$ENV_FILE.new"
chmod 600 "$ENV_FILE.new"
mv "$ENV_FILE.new" "$ENV_FILE"
TOKEN=""
PROXY=""

# One line that reads the file in every new shell.
LINE="[ -r '$ENV_FILE' ] && . '$ENV_FILE'"
ONECLI_PROFILE=\${ONECLI_PROFILE:-}
if [ -n "$ONECLI_PROFILE" ]; then
  PROFILE="$ONECLI_PROFILE"
elif [ "$(id -u)" = "0" ] && [ -d /etc/profile.d ]; then
  PROFILE=/etc/profile.d/onecli.sh
else
  PROFILE="$HOME/.profile"
fi
if ! grep -qsF "$LINE" "$PROFILE"; then
  if [ -n "$(tail -c 1 "$PROFILE" 2>/dev/null)" ]; then
    say "" >>"$PROFILE"
  fi
  ( umask 022; say "$LINE" >>"$PROFILE" )
fi

say "Wrote $ENV_FILE for the agent session's token."
say "Open a new shell, or run: . $ENV_FILE"
`;
};

export const installConnectRoutes = () => {
  const app = new Hono();

  // GET /connect: the same text for everyone, with no secret in it.
  app.get(
    "/",
    () =>
      new Response(
        buildConnectScript({
          apiUrl: getSelfUrl(),
          gateway: agentGateway(),
          apiSkipsGateway: buildCapability("agentApiSkipsGateway"),
        }),
        {
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-cache",
          },
        },
      ),
  );

  return app;
};
