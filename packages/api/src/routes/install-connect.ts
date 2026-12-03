import { Hono } from "hono";
import { agentGateway } from "../lib/agent-gateway";
import type { AgentGateway } from "../lib/agent-gateway";
import { buildCapability } from "../lib/build-capabilities";
import { getSelfUrl } from "../providers";

/**
 * `GET /v1/install/connect`: the script a person pipes into `sh` to connect
 * the place it runs in, as one agent, to one vault.
 *
 * The script needs `sh` and `curl` and nothing else. It is the same for
 * every caller and holds no secret: the connect token is an argument the
 * person adds on their own command line, it is sent to the api once, and it
 * is never written to disk. What the script writes is `agent.env`, mode
 * 0600, with the agent's credential under its own name
 * (`ONECLI_AGENT_CREDENTIAL`, which the CLI and the SDK read) and inside
 * the proxy URL.
 *
 * Trust is two files beside agent.env, as the CLI writes them
 * (internal/agentenv): `gateway-ca.pem`, the gateway's CA alone, for
 * NODE_EXTRA_CA_CERTS (which adds to Node's roots); and `ca-bundle.pem`,
 * the system roots then the gateway's CA, for every setting that REPLACES
 * a trust store (SSL_CERT_FILE, CURL_CA_BUNDLE, REQUESTS_CA_BUNDLE,
 * GIT_SSL_CAINFO, PGSSLROOTCERT). Over an `https://` proxy the client checks
 * the gateway's own certificate (a public one on hosted) on the proxy hop,
 * and the agent may call hosts past the proxy too, so the CA alone is not
 * enough. With no system roots the script stops before the trade.
 *
 * `agent.env` is sourced by a shell, so every value put in it is checked
 * against a strict set of characters first, here for what is baked in and
 * in the script for what the api answers.
 */

export interface ConnectScriptInput {
  /** The api's own origin, as this deployment is reached. */
  apiUrl: string;
  /** Where an agent reaches the gateway. Used when no trade is made. */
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

/** The same places, in the same order, as the CLI (agentenv.SystemCAPaths). */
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
# OneCLI: connect this place, as one agent, to one vault.
#   sh -s -- <connect token> [--name <name>] [--replace]
#   sh -s -- --credential <agent credential>
# Needs sh and curl. Writes agent.env (mode 0600). The connect token is
# sent once and never written to disk.
# ONECLI_HOME names the folder for agent.env. ONECLI_PROFILE names the file
# that gets the one line which reads it in a new shell.
set -eu

ONECLI_API_HOST='${apiUrl}'
DEFAULT_ADDRESS='${input.gateway.address}'
DEFAULT_SCHEME='${input.gateway.scheme}'

say() { printf '%s\\n' "$*"; }
fail() { printf '%s\\n' "onecli: $*" >&2; exit 1; }

usage() {
  say "Usage:"
  say "  sh -s -- <connect token> [--name <name>] [--replace]"
  say "  sh -s -- --credential <agent credential>"
}

TOKEN=""
NAME=""
REPLACE=false
CREDENTIAL=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --name)
      [ "$#" -ge 2 ] || fail "--name needs a value."
      NAME="$2"
      shift 2
      ;;
    --replace)
      REPLACE=true
      shift
      ;;
    --credential)
      [ "$#" -ge 2 ] || fail "--credential needs a value."
      CREDENTIAL="$2"
      shift 2
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    oc_connect_*)
      [ -z "$TOKEN" ] || fail "Give one connect token."
      TOKEN="$1"
      shift
      ;;
    *)
      # The argument is not printed: it may be a mistyped token.
      usage >&2
      fail "An argument was not understood."
      ;;
  esac
done

command -v curl >/dev/null 2>&1 || fail "curl is needed and was not found."

# Only letters, digits and underscores: these go into a header and a file.
plain() {
  case "$1" in
    "" | *[!A-Za-z0-9_]*) return 1 ;;
  esac
  return 0
}

if [ -n "$TOKEN" ] && [ -n "$CREDENTIAL" ]; then
  fail "Give a connect token or --credential, not both."
fi
if [ -z "$TOKEN" ] && [ -z "$CREDENTIAL" ]; then
  usage >&2
  fail "A connect token is needed. Copy the command from the vault's page."
fi
if [ -n "$TOKEN" ]; then
  plain "$TOKEN" || fail "That is not a connect token."
fi
if [ -n "$CREDENTIAL" ]; then
  case "$CREDENTIAL" in
    oc_agent_*) ;;
    *) fail "That is not an agent credential." ;;
  esac
  plain "$CREDENTIAL" || fail "That is not an agent credential."
fi
case "$NAME" in
  *[[:cntrl:]]* | *\\"* | *\\\\*)
    fail "The name cannot hold a quote, a backslash or a control character."
    ;;
esac

# This machine's name, for the agent's own name when --name is not given.
# Only a plain host name is sent; anything else is left to the server.
HOST=$(hostname 2>/dev/null | cut -c1-64)
case "$HOST" in
  *[!A-Za-z0-9._-]*) HOST="" ;;
esac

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

# A shell that read agent.env trusts the files written here. The calls
# below go straight to the api, past the gateway, so they must not be held
# to them. A bundle of the person's own is left as it is.
if [ "\${CURL_CA_BUNDLE:-}" = "$CA_FILE" ]; then unset CURL_CA_BUNDLE; fi
if [ "\${SSL_CERT_FILE:-}" = "$CA_FILE" ]; then unset SSL_CERT_FILE; fi
if [ "\${CURL_CA_BUNDLE:-}" = "$BUNDLE_FILE" ]; then unset CURL_CA_BUNDLE; fi
if [ "\${SSL_CERT_FILE:-}" = "$BUNDLE_FILE" ]; then unset SSL_CERT_FILE; fi

# The system's root certificates: the first of the CLI's places that holds
# a certificate. Never SSL_CERT_FILE: in a shell that read agent.env that
# is the bundle written here. None found: stop before anything is made.
ROOTS=""
for f in ${systemRoots.map((path) => `'${path}'`).join(" ")}; do
  if [ -f "$f" ] && grep -q '^-----BEGIN CERTIFICATE-----' "$f" 2>/dev/null; then
    ROOTS="$f"
    break
  fi
done
[ -n "$ROOTS" ] ||
  fail "No system root certificates were found (looked in ${systemRoots.join(", ")}). Install ca-certificates and run again."

# What runs here. ONECLI_RUNTIME=docker|linux|macos|windows overrides the guess.
RUNTIME=linux
case "$(uname -s 2>/dev/null)" in
  Darwin) RUNTIME=macos ;;
  MINGW* | MSYS* | CYGWIN*) RUNTIME=windows ;;
esac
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

# The agent's own calls to a self-hosted api go straight to it, not through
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

# The credential this place already holds, if any.
HELD=""
if [ -f "$ENV_FILE" ]; then
  HELD=$(sed -n -E "s|^export HTTPS_PROXY='https?://x:(oc_agent_[A-Za-z0-9_]+)@.*$|\\\\1|p" "$ENV_FILE" | head -n 1)
  plain "$HELD" || HELD=""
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
# written through: a link planted there cannot carry the credential away.
rm -f "$CA_FILE.new" "$BUNDLE_FILE.new" "$ENV_FILE.new"
set -C

# The gateway's certificate first: with none, nothing is made.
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

AGENT_ID=""
VAULT_ID=""
AGENT_NAME=""
ADDRESS="$DEFAULT_ADDRESS"
SCHEME="$DEFAULT_SCHEME"

if [ -n "$TOKEN" ]; then
  BODY="{\\"runtime\\":\\"$RUNTIME\\",\\"replace\\":$REPLACE"
  if [ -n "$NAME" ]; then
    BODY="$BODY,\\"name\\":\\"$NAME\\""
  elif [ -n "$HOST" ]; then
    BODY="$BODY,\\"host\\":\\"$HOST\\""
  fi
  BODY="$BODY}"

  # The token and the held credential reach curl on its standard input,
  # never on its command line and never in a file.
  ANSWER=$(
    {
      printf 'header = "Authorization: Bearer %s"\\n' "$TOKEN"
      if [ -n "$HELD" ]; then
        printf 'header = "OneCLI-Agent-Credential: %s"\\n' "$HELD"
      fi
    } | curl --noproxy '*' -sS -K - -X POST \\
      -H 'Content-Type: application/json' \\
      --data "$BODY" \\
      -w '\\n%{http_code}' \\
      "$ONECLI_API_HOST/v2/agents"
  ) || fail "Could not reach $ONECLI_API_HOST."
  # Forget the connect token: it is not needed again.
  TOKEN=""
  unset TOKEN

  STATUS=$(printf '%s\\n' "$ANSWER" | tail -n 1)
  JSON=$(printf '%s\\n' "$ANSWER" | sed '$d')

  # One string field of the answer, with control characters removed.
  field() {
    printf '%s' "$JSON" | grep -o "\\"$1\\":\\"[^\\"]*\\"" | head -n 1 |
      cut -d'"' -f4 | tr -d '\\000-\\037\\177'
  }
  last_message() {
    printf '%s' "$JSON" | grep -o '"message":"[^"]*"' | tail -n 1 |
      cut -d'"' -f4 | tr -d '\\000-\\037\\177'
  }

  case "$STATUS" in
    200)
      say "Already connected to vault $(field vaultId) as $(field name)."
      say "Nothing was changed. To use it in this shell: . $ENV_FILE"
      exit 0
      ;;
    201) ;;
    401)
      fail "The connect token was not accepted. Copy a new command from the vault's page."
      ;;
    409)
      if [ "$(field issue)" = "agent_on_other_vault" ]; then
        WHERE=$(last_message | sed -E 's/^This agent is connected to (.*)\\. Send replace.*$/\\1/')
        [ -n "$WHERE" ] || WHERE="another vault"
        fail "This agent is connected to $WHERE. Run again with --replace to move it to this vault."
      fi
      fail "$(last_message)"
      ;;
    *)
      MESSAGE=$(last_message)
      [ -n "$MESSAGE" ] || MESSAGE="The server answered $STATUS."
      fail "$MESSAGE"
      ;;
  esac

  CREDENTIAL=$(field credential)
  AGENT_ID=$(field id)
  VAULT_ID=$(field vaultId)
  AGENT_NAME=$(field name)
  ADDRESS=$(field address)
  SCHEME=$(field scheme)
  JSON=""
  ANSWER=""
fi

# agent.env is read by a shell. Nothing goes in that is not plainly safe.
case "$CREDENTIAL" in
  oc_agent_*) ;;
  *) fail "The server's answer had no agent credential. Nothing was written." ;;
esac
plain "$CREDENTIAL" || fail "The server's answer was not safe to write. Nothing was written."
case "$SCHEME" in
  http | https) ;;
  *) fail "The server's answer was not safe to write. Nothing was written." ;;
esac
case "$ADDRESS" in
  "" | *[!A-Za-z0-9.:-]*) fail "The server's answer was not safe to write. Nothing was written." ;;
esac
if [ "$VIA_HOST" = true ]; then
  case "$ADDRESS" in
    127.0.0.1:* | localhost:*) ADDRESS="host.docker.internal:\${ADDRESS#*:}" ;;
  esac
fi
case "$AGENT_ID$VAULT_ID" in
  *[!A-Za-z0-9_-]*) fail "The server's answer was not safe to write. Nothing was written." ;;
esac

PROXY="$SCHEME://x:$CREDENTIAL@$ADDRESS"
{
  say "# Written by the OneCLI connect script. Holds this agent's credential."
  if [ -n "$AGENT_ID" ]; then
    say "export ONECLI_AGENT_ID='$AGENT_ID'"
    say "export ONECLI_VAULT_ID='$VAULT_ID'"
  fi
  # The name the CLI and the SDK read the credential from.
  say "export ONECLI_AGENT_CREDENTIAL='$CREDENTIAL'"
  # The api that minted it. The CLI and the SDK default to the hosted one,
  # so without this an agent of any other install calls the wrong server.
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
} >"$ENV_FILE.new"
chmod 600 "$ENV_FILE.new"
mv "$ENV_FILE.new" "$ENV_FILE"
CREDENTIAL=""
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
  ( umask 022; say "$LINE" >>"$PROFILE" )
fi

if [ -n "$AGENT_NAME" ]; then
  say "Connected as $AGENT_NAME to vault $VAULT_ID."
else
  say "Wrote $ENV_FILE for the agent credential you gave."
fi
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
