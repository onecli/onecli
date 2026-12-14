#!/bin/sh

# OneCLI - Open-Source Credential Vault for AI Agents
# Source: https://github.com/onecli/onecli
# License: See repository for license details
#
# Usage: curl -fsSL https://onecli.sh/install | sh
#
# The URL people open OneCLI at (the ONE networking var most installs set —
# every other address derives from it; http means ports, https means a proxy):
#   export ONECLI_EXTERNAL_URL=http://192.168.1.50:10254
#   curl -fsSL https://onecli.sh/install | sh
#
# Custom bind host (which interface the ports publish on; listen-only):
#   export ONECLI_BIND_HOST=192.168.1.50
#   curl -fsSL https://onecli.sh/install | sh
#
# Custom app/gateway/api ports (e.g. for multi-user hosts):
#   export ONECLI_APP_PORT=11254
#   export ONECLI_GATEWAY_PORT=11255
#   export ONECLI_API_PORT=11256
#   curl -fsSL https://onecli.sh/install | sh
#
# Pin a specific version:
#   export ONECLI_VERSION=1.2.0
#   curl -fsSL https://onecli.sh/install | sh
#
# Re-running this script IS the update path: it refreshes every image and
# restarts the stack on them.
#
# This script checks for Docker, downloads the docker-compose.yml matching the
# requested version, and starts OneCLI (dashboard + API + gateway + PostgreSQL)
# on ports 10254/10255/10256 by default.

INSTALL_DIR="$HOME/.onecli"
COMPOSE_FILE="$INSTALL_DIR/docker-compose.yml"
ENV_FILE="$INSTALL_DIR/.env"
# v2 split the all-in-one container into web + gateway + api services.
# Installs pinned to a pre-2.0 version keep receiving the compose that matches
# those images (docker-compose.legacy.yml, frozen alongside them).
COMPOSE_URL_NEW="https://raw.githubusercontent.com/onecli/onecli/main/docker/docker-compose.yml"
COMPOSE_URL_LEGACY="https://raw.githubusercontent.com/onecli/onecli/main/docker/docker-compose.legacy.yml"
PROJECT_NAME="onecli"

# Which compose file serves this version: a numeric major below 2 gets the
# legacy all-in-one stack; everything else (2+, "latest", unset, non-numeric)
# gets the current split stack. Handles "1", "1.45", "1.45.0", "v1.44.2".
compose_url_for_version() {
  v="${1#v}"
  major="${v%%[!0-9]*}"
  if [ -n "$major" ] && [ "$major" -lt 2 ]; then
    echo "$COMPOSE_URL_LEGACY"
  else
    echo "$COMPOSE_URL_NEW"
  fi
}

# Detect the correct bind host for Docker port bindings.
# Never 0.0.0.0 — that would expose services to the network.
detect_bind_host() {
  # 1. Explicit env var — user knows best
  if [ -n "$ONECLI_BIND_HOST" ]; then
    echo "$ONECLI_BIND_HOST"
    return
  fi

  # 2. A previously persisted decision — the install's own .env is the record
  # (parity with the setup wizard, which persists its detection too).
  if [ -f "$ENV_FILE" ]; then
    _persisted=$(grep "^ONECLI_BIND_HOST=" "$ENV_FILE" | tail -1 | cut -d= -f2-)
    if [ -n "$_persisted" ]; then
      echo "$_persisted"
      return
    fi
  fi

  # 3. macOS — Docker Desktop, loopback works
  if [ "$(uname -s)" = "Darwin" ]; then
    echo "127.0.0.1"
    return
  fi

  # 4. WSL — same VM routing as macOS (check /proc, not env vars)
  if [ -f /proc/sys/fs/binfmt_misc/WSLInterop ]; then
    echo "127.0.0.1"
    return
  fi

  # 5. Bare-metal Linux — bind to docker0 bridge IP
  if command -v ip >/dev/null 2>&1; then
    DOCKER0_IP=$(ip -4 addr show docker0 2>/dev/null | awk '/inet / {split($2, a, "/"); print a[1]; exit}')
    if [ -n "$DOCKER0_IP" ]; then
      echo "$DOCKER0_IP"
      return
    fi
  fi

  # 6. Cannot determine safely
  echo ""
}

port_in_use() {
  if command -v lsof >/dev/null 2>&1; then
    lsof -iTCP:"$1" -sTCP:LISTEN -P -n >/dev/null 2>&1
  elif command -v ss >/dev/null 2>&1; then
    ss -tlnp "sport = :$1" 2>/dev/null | grep -q LISTEN
  else
    false
  fi
}

# Idempotently ensure a secret exists in $ENV_FILE: keep an existing line,
# otherwise append $2 (or a fresh random value).
ensure_env_secret() {
  if [ -f "$ENV_FILE" ] && grep -q "^$1=" "$ENV_FILE"; then
    return
  fi
  _val="$2"
  if [ -z "$_val" ]; then
    _val=$(head -c 32 /dev/urandom | base64 | tr -d '\n')
  fi
  printf '%s=%s\n' "$1" "$_val" >> "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

# Idempotently ensure a plain (non-secret) setting exists in $ENV_FILE.
ensure_env_value() {
  if [ -f "$ENV_FILE" ] && grep -q "^$1=" "$ENV_FILE"; then
    return
  fi
  printf '%s=%s\n' "$1" "$2" >> "$ENV_FILE"
  chmod 600 "$ENV_FILE"
}

# The bundled database's password. A database already in the volume was made
# with the old default, so it keeps that value (docs/self-hosting.md,
# Upgrading, says how to change it).
provision_postgres_password() {
  if docker volume inspect "${PROJECT_NAME}_pgdata" >/dev/null 2>&1; then
    ensure_env_value POSTGRES_PASSWORD onecli
  else
    ensure_env_value POSTGRES_PASSWORD "$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
}

# Pre-2.0 all-in-one images auto-generated the encryption key inside the
# app-data volume; the split stack requires it as an env var. Carry it over so
# an upgraded install keeps decrypting its existing secrets.
legacy_volume_secret() {
  if ! docker volume inspect "${PROJECT_NAME}_app-data" >/dev/null 2>&1; then
    return
  fi
  docker run --rm -v "${PROJECT_NAME}_app-data:/data:ro" alpine:3.21 \
    cat /data/secret-encryption-key 2>/dev/null | tr -d '\r\n'
}

strip_trailing_slashes() {
  printf '%s' "$1" | sed 's:/*$::'
}

# Whether a bind host names an address people and agents can reach: non-blank,
# non-loopback, non-wildcard (the same rule as the setup wizard). Install
# writes such a bind into the .env as ONECLI_EXTERNAL_URL and the agents'
# gateway address. The running stack never reads a URL from the bind. A
# loopback bind means the localhost defaults are already right; a wildcard is
# a listen address that must never become an advertised one (the resolver
# rejects it at boot, so writing it would crash-loop the stack).
bind_is_reachable() {
  case "$1" in
    "" | 127.0.0.1 | ::1 | "[::1]" | localhost | 0.0.0.0 | :: | "[::]") return 1 ;;
  esac
  return 0
}

# The bind as it goes before :port in a URL: an IPv6 literal (it has a
# colon) in brackets, once. Names and IPv4 addresses pass as they are.
url_host() {
  case "$1" in
    \[*) printf '%s' "$1" ;;
    *:*) printf '[%s]' "$1" ;;
    *) printf '%s' "$1" ;;
  esac
}

# The host part of an http(s) URL with no path: the brackets of an IPv6
# literal kept, the port dropped.
url_hostpart() {
  _h="${1#*://}"
  case "$_h" in
    \[*) printf '%s]' "${_h%%]*}" ;;
    *) printf '%s' "${_h%%:*}" ;;
  esac
}

# A variable's effective value the way compose interpolation sees it: the
# shell export wins, then the install's own .env line.
env_or_file() {
  eval _v="\${$1:-}"
  if [ -n "$_v" ]; then
    printf '%s' "$_v"
    return
  fi
  if [ -f "$ENV_FILE" ]; then
    # Trailing whitespace and a CRLF carriage return are stripped, exactly as
    # compose does when it reads the same file. Without this a .env saved on
    # Windows/WSL hands back "value\r", which is not the value compose sees.
    # The EXPORT branch above is deliberately left verbatim, since that is the
    # value compose itself interpolates.
    grep "^$1=" "$ENV_FILE" | tail -1 | cut -d= -f2- | sed 's/[[:space:]]*$//'
  fi
}

# Strict validation for the canonical var only (legacy APP_URL stays lenient):
# scheme required, no path or query, never a wildcard bind address. Every
# refusal names the fix.
validate_external_url() {
  case "$1" in
    http://* | https://*) ;;
    *)
      echo "Error: ONECLI_EXTERNAL_URL=\"$1\" has no scheme." >&2
      echo "Write http:// or https:// explicitly (http means ports; https means a proxy)." >&2
      return 1
      ;;
  esac
  _hostpart="${1#*://}"
  case "$_hostpart" in
    */* | *\?*)
      echo "Error: ONECLI_EXTERNAL_URL=\"$1\" carries a path or query." >&2
      echo "Use scheme://host[:port] only; subpath serving is unsupported." >&2
      return 1
      ;;
  esac
  case "$_hostpart" in
    0.0.0.0 | 0.0.0.0:* | \[::\] | \[::\]:*)
      echo "Error: ONECLI_EXTERNAL_URL=\"$1\" names a bind address." >&2
      echo "Set ONECLI_BIND_HOST for where ports publish, and ONECLI_EXTERNAL_URL to the address people browse to." >&2
      return 1
      ;;
  esac
}

# The canonical-URL record in the install's .env: honor an exported value
# (validated), keep any existing configuration, freeze the detected address
# when the bind is non-loopback (the pre-refactor compose behavior, now
# written down), and leave a self-documenting hint otherwise. A later run
# whose exported value differs never overwrites the file (keep-existing law);
# compose still prefers the export for that run.
provision_external_url() {
  if [ -n "${ONECLI_EXTERNAL_URL:-}" ]; then
    _url=$(strip_trailing_slashes "$ONECLI_EXTERNAL_URL")
    validate_external_url "$_url" || return 1
    ensure_env_value ONECLI_EXTERNAL_URL "$_url"
    return 0
  fi
  if [ -f "$ENV_FILE" ] && grep -q "^ONECLI_EXTERNAL_URL=\|^APP_URL=" "$ENV_FILE"; then
    return 0
  fi
  if [ -n "${APP_URL:-}" ]; then
    return 0
  fi
  if bind_is_reachable "$ONECLI_BIND_HOST"; then
    _url="http://$(url_host "$ONECLI_BIND_HOST"):${ONECLI_APP_PORT:-10254}"
    # Defense in depth: an exotic bind value that would not survive the
    # resolver's boot validation gets the hint instead of a frozen line the
    # stack then refuses to start with.
    if validate_external_url "$_url" 2>/dev/null; then
      printf '# Frozen at install from the detected bind address; edit to the address people browse to.\n' >> "$ENV_FILE"
      printf 'ONECLI_EXTERNAL_URL=%s\n' "$_url" >> "$ENV_FILE"
      chmod 600 "$ENV_FILE"
      return 0
    fi
  fi
  if ! grep -q "ONECLI_EXTERNAL_URL" "$ENV_FILE" 2>/dev/null; then
    printf '# The URL people open OneCLI at; every other address derives from it.\n' >> "$ENV_FILE"
    printf '# http means ports; https means a proxy in front. Uncomment to change:\n' >> "$ENV_FILE"
    printf '# ONECLI_EXTERNAL_URL=http://localhost:%s\n' "${ONECLI_APP_PORT:-10254}" >> "$ENV_FILE"
    chmod 600 "$ENV_FILE"
  fi
}

# Where agents reach the gateway: on a bridge or LAN bind, the address the
# gateway port publishes on answers from the host and from containers on the
# default bridge alike. A loopback bind keeps the compose default. Agents
# take host:port with a name or an IPv4 address, so an IPv6 bind hands them
# the URL's host name, and refuses when the URL has none.
provision_agent_proxy_address() {
  if [ -n "$(env_or_file ONECLI_AGENT_PROXY_ADDRESS)" ] || [ -n "$(env_or_file GATEWAY_BASE_URL)" ]; then
    return 0
  fi
  bind_is_reachable "$ONECLI_BIND_HOST" || return 0
  _agent_host="$ONECLI_BIND_HOST"
  case "$ONECLI_BIND_HOST" in
    *:*)
      _agent_host=$(url_hostpart "$(env_or_file ONECLI_EXTERNAL_URL)")
      case "$_agent_host" in
        "" | \[* | localhost | 127.0.0.1)
          echo "Error: ONECLI_BIND_HOST=$ONECLI_BIND_HOST is an IPv6 address, and agents reach the gateway by a host name or an IPv4 address." >&2
          echo "Set ONECLI_EXTERNAL_URL=http://<a name that resolves to it>:10254, or ONECLI_AGENT_PROXY_ADDRESS=<that name>:10255, and try again." >&2
          return 1
          ;;
      esac
      ;;
  esac
  ensure_env_value ONECLI_AGENT_PROXY_ADDRESS "$_agent_host:$(env_or_file ONECLI_GATEWAY_PORT | grep . || echo 10255)"
}

# The addresses the stack will actually advertise — the POSIX re-statement of
# the resolver's chain head, for the success block and the --print-resolved
# verification hook. Sets RESOLVED_EXTERNAL / RESOLVED_API / RESOLVED_GATEWAY.
resolve_display_urls() {
  RESOLVED_EXTERNAL=$(env_or_file ONECLI_EXTERNAL_URL)
  _class="canonical"
  if [ -z "$RESOLVED_EXTERNAL" ]; then
    RESOLVED_EXTERNAL=$(env_or_file APP_URL)
    _class="alias"
  fi
  if [ -z "$RESOLVED_EXTERNAL" ]; then
    RESOLVED_EXTERNAL="http://localhost:${ONECLI_APP_PORT:-10254}"
    _class="derived"
  fi
  RESOLVED_EXTERNAL=$(strip_trailing_slashes "$RESOLVED_EXTERNAL")
  # A bare legacy APP_URL never derives the other origins (frozen contract);
  # the canonical URL and the localhost default do: https means one proxied
  # origin with the gateway under /gw, http means same host on the service
  # ports.
  if [ "$_class" = "alias" ]; then
    RESOLVED_API="http://localhost:${ONECLI_API_PORT:-10256}"
    RESOLVED_GATEWAY="http://localhost:${ONECLI_GATEWAY_PORT:-10255}"
    return
  fi
  case "$RESOLVED_EXTERNAL" in
    https://*)
      RESOLVED_API="$RESOLVED_EXTERNAL"
      RESOLVED_GATEWAY="$RESOLVED_EXTERNAL/gw"
      ;;
    *)
      _host=$(url_hostpart "$RESOLVED_EXTERNAL")
      RESOLVED_API="http://$_host:${ONECLI_API_PORT:-10256}"
      RESOLVED_GATEWAY="http://$_host:${ONECLI_GATEWAY_PORT:-10255}"
      ;;
  esac
}

# The banner: >> onecli with the robot and a gold key, as on onecli.sh. Colour
# and block characters are for a person at a terminal; anything else (a pipe,
# a log, NO_COLOR, a dumb terminal) gets the name in plain text.
banner() {
  if [ -t 1 ] && [ -z "${NO_COLOR:-}" ] && [ "${TERM:-dumb}" != "dumb" ]; then
    printf '\n'
    printf '                                              \033[0m\033[38;2;244;251;247m▄█▄\033[0m      \033[0m\033[38;2;255;244;194m▄\033[0m\033[38;2;255;215;94m▄▄\033[0m \033[0m\n'
    printf '                                    \033[0m\033[38;2;147;227;180m▄\033[0m  \033[0m\033[38;2;147;227;180m▄\033[0m     \033[0m\033[38;2;244;251;247m█\033[0m\033[38;2;244;251;247m\033[48;2;4;38;26m▀\033[0m\033[38;2;244;251;247m█\033[0m\033[38;2;244;251;247m\033[48;2;4;38;26m▀\033[0m\033[38;2;244;251;247m█\033[0m     \033[0m\033[38;2;255;215;94m█▄█\033[0m \033[0m\n'
    printf '  \033[0m\033[38;2;63;220;126m▄\033[0m   \033[0m\033[38;2;63;220;126m▄\033[0m      \033[0m\033[38;2;147;227;180m▄▄▄\033[0m  \033[0m\033[38;2;147;227;180m▄▄▄▄\033[0m   \033[0m\033[38;2;147;227;180m▄▄▄\033[0m   \033[0m\033[38;2;147;227;180m▄▄▄▄\033[0m \033[0m\033[38;2;147;227;180m█\033[0m  \033[0m\033[38;2;147;227;180m▄\033[0m     \033[0m\033[38;2;244;251;247m▀\033[0m\033[38;2;244;251;247m\033[48;2;207;230;217m▀▀▀\033[0m\033[38;2;244;251;247m▀\033[0m      \033[0m\033[38;2;255;215;94m█▄\033[0m \033[0m\n'
    printf '   \033[0m\033[38;2;63;220;126m▀▄\033[0m  \033[0m\033[38;2;63;220;126m▀▄\033[0m   \033[0m\033[38;2;147;227;180m█\033[0m   \033[0m\033[38;2;147;227;180m█\033[0m \033[0m\033[38;2;147;227;180m█\033[0m   \033[0m\033[38;2;147;227;180m█\033[0m \033[0m\033[38;2;147;227;180m█▄▄▄█\033[0m \033[0m\033[38;2;147;227;180m█\033[0m     \033[0m\033[38;2;147;227;180m█\033[0m  \033[0m\033[38;2;147;227;180m█\033[0m    \033[0m\033[38;2;244;251;247m▄▀███▀▄\033[0m     \033[0m\033[38;2;255;215;94m█▄\033[0m \033[0m\n'
    printf '  \033[0m\033[38;2;63;220;126m▄▀\033[0m  \033[0m\033[38;2;63;220;126m▄▀\033[0m    \033[0m\033[38;2;147;227;180m▀▄▄▄▀\033[0m \033[0m\033[38;2;147;227;180m█\033[0m   \033[0m\033[38;2;147;227;180m█\033[0m \033[0m\033[38;2;147;227;180m▀▄▄▄▄\033[0m \033[0m\033[38;2;147;227;180m▀▄▄▄▄\033[0m \033[0m\033[38;2;147;227;180m▀▄\033[0m \033[0m\033[38;2;147;227;180m█\033[0m      \033[0m\033[38;2;244;251;247m█\033[0m \033[0m\033[38;2;244;251;247m█\033[0m       \033[0m\033[38;2;255;215;94m▀\033[0m  \033[0m\n'
  else
    printf '\n  >> onecli\n'
  fi
}

main() {
  banner
  echo ""
  echo "  The vault for agents."
  echo ""

  # ── Prerequisites ──

  if ! command -v docker >/dev/null 2>&1; then
    echo "Error: Docker is not installed." >&2
    echo "" >&2
    echo "Install Docker first: https://docs.docker.com/get-docker/" >&2
    exit 1
  fi

  if ! docker info >/dev/null 2>&1; then
    echo "Error: Docker daemon is not running." >&2
    echo "Please start Docker and try again." >&2
    exit 1
  fi

  if ! docker compose version >/dev/null 2>&1; then
    echo "Error: Docker Compose is not available." >&2
    echo "Please install Docker Compose: https://docs.docker.com/compose/install/" >&2
    exit 1
  fi

  # ── Detect bind host ──

  ONECLI_BIND_HOST=$(detect_bind_host)
  if [ -z "$ONECLI_BIND_HOST" ]; then
    echo "Error: Could not safely determine a bind address for OneCLI." >&2
    echo "" >&2
    echo "Please set ONECLI_BIND_HOST and try again:" >&2
    echo "  export ONECLI_BIND_HOST=<your-ip>" >&2
    echo "  curl -fsSL https://onecli.sh/install | sh" >&2
    exit 1
  fi
  export ONECLI_BIND_HOST
  echo "  Bind host: $ONECLI_BIND_HOST"

  # ── Resolve version → compose flavor ──

  ONECLI_VERSION="${ONECLI_VERSION:-latest}"
  export ONECLI_VERSION
  echo "  Version:   $ONECLI_VERSION"

  COMPOSE_URL=$(compose_url_for_version "$ONECLI_VERSION")
  if [ "$COMPOSE_URL" = "$COMPOSE_URL_LEGACY" ]; then
    STACK="legacy"
    echo "  Stack:     pre-2.0 all-in-one (legacy compose)"
  else
    STACK="split"
  fi

  # ── Download docker-compose.yml ──

  if ! mkdir -p "$INSTALL_DIR"; then
    echo "Error: Failed to create $INSTALL_DIR" >&2
    exit 1
  fi
  echo "  Downloading docker-compose.yml..."
  if command -v curl >/dev/null 2>&1; then
    if ! curl -fsSL "$COMPOSE_URL" -o "$COMPOSE_FILE"; then
      echo "Error: Failed to download docker-compose.yml from $COMPOSE_URL" >&2
      exit 1
    fi
  elif command -v wget >/dev/null 2>&1; then
    if ! wget -qO "$COMPOSE_FILE" "$COMPOSE_URL"; then
      echo "Error: Failed to download docker-compose.yml from $COMPOSE_URL" >&2
      exit 1
    fi
  else
    echo "Error: curl or wget is required." >&2
    exit 1
  fi

  # ── Persist the publish-plane decisions ──
  # The install's .env is the record: a later bare `docker compose up` must
  # reproduce exactly this install (an exported-only bind used to silently
  # revert to loopback). Exported custom ports are recorded for the same
  # reason; defaults stay implicit.

  ensure_env_value ONECLI_BIND_HOST "$ONECLI_BIND_HOST"
  for pair in "ONECLI_APP_PORT:${ONECLI_APP_PORT:-}" "ONECLI_GATEWAY_PORT:${ONECLI_GATEWAY_PORT:-}" "ONECLI_API_PORT:${ONECLI_API_PORT:-}"; do
    _var="${pair%%:*}"
    _val="${pair#*:}"
    if [ -n "$_val" ]; then
      ensure_env_value "$_var" "$_val"
    fi
  done

  # ── Required secrets (split stack) ──
  # Must exist before ANY compose command touches the file — it refuses to
  # interpolate without them. Existing values are never overwritten.

  if [ "$STACK" = "split" ]; then
    if [ -f "$ENV_FILE" ] && grep -q "^SECRET_ENCRYPTION_KEY=" "$ENV_FILE"; then
      : # already provisioned — don't probe the legacy volume
    else
      ensure_env_secret SECRET_ENCRYPTION_KEY "$(legacy_volume_secret)"
    fi
    ensure_env_secret GATEWAY_INTERNAL_SECRET ""
    # Hashes stored keys. Its own secret, so rotating the one above never
    # signs out a key. 44 characters (base64 of 32 bytes), over the 32 the
    # api needs.
    ensure_env_secret CREDENTIAL_PEPPER_SECRET ""
    # Signs session cookies. Generated here so a fresh install can reach its
    # signup screen, and idempotent so an upgrade from a release that had no
    # logins provisions one without the operator having to know it exists.
    ensure_env_secret BETTER_AUTH_SECRET ""
    provision_postgres_password
    # The canonical public URL (validated, persisted, frozen, or hinted).
    provision_external_url || exit 1
    provision_agent_proxy_address || exit 1
  fi

  # ── Pull ──
  # Before anything stops: a failed pull (registry outage, rate limit, a
  # version tag that does not exist) must leave a running install serving.

  echo "  Pulling latest images..."
  if ! docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" pull; then
    echo "Error: Failed to pull OneCLI images. Check your network connection." >&2
    echo "Nothing was stopped; any running OneCLI services are unchanged." >&2
    exit 1
  fi

  # ── Stop existing services ──
  # Label-gated so containers from a previous stack shape are seen too, and
  # --remove-orphans so upgrading past the all-in-one actually retires its
  # container (it is not a service in the new file).

  if docker ps -aq --filter "label=com.docker.compose.project=$PROJECT_NAME" 2>/dev/null | grep -q .; then
    echo "  Stopping existing OneCLI services..."
    if ! docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" down --remove-orphans; then
      echo "Error: Failed to stop existing OneCLI services." >&2
      exit 1
    fi
  fi

  # ── Check for port conflicts ──
  # Effective values, not just exports: compose interpolation reads the
  # install's .env too, so a port persisted by a previous run must be the one
  # probed here.

  if [ "$STACK" = "split" ]; then
    for pair in "ONECLI_APP_PORT:$(env_or_file ONECLI_APP_PORT):10254" "ONECLI_GATEWAY_PORT:$(env_or_file ONECLI_GATEWAY_PORT):10255" "ONECLI_API_PORT:$(env_or_file ONECLI_API_PORT):10256"; do
      var="${pair%%:*}"
      _rest="${pair#*:}"
      port="${_rest%%:*}"
      port="${port:-${_rest#*:}}"
      if port_in_use "$port"; then
        echo "Error: Port $port is already in use." >&2
        echo "" >&2
        echo "Pick a free port:" >&2
        echo "  export $var=<free-port>" >&2
        echo "  curl -fsSL https://onecli.sh/install | sh" >&2
        exit 1
      fi
    done
  fi

  # ── Start ──

  echo "  Starting OneCLI..."
  if ! docker compose -p "$PROJECT_NAME" -f "$COMPOSE_FILE" up -d --wait; then
    echo "" >&2
    echo "Error: Failed to start OneCLI." >&2
    echo "  A failed database migration is the most common cause. Inspect it with:" >&2
    echo "    docker compose -p $PROJECT_NAME -f $COMPOSE_FILE logs migrations" >&2
    echo "  Then the api itself:" >&2
    echo "    docker compose -p $PROJECT_NAME -f $COMPOSE_FILE logs api" >&2
    echo "  Note: the stack needs Docker Compose >= 2.19." >&2
    exit 1
  fi

  # ── Success ──

  echo ""
  echo "  OneCLI is running!"
  echo ""
  if [ "$STACK" = "split" ]; then
    resolve_display_urls
    echo "  Dashboard:  $RESOLVED_EXTERNAL"
    echo "  Gateway:    $RESOLVED_GATEWAY"
    echo "  API:        $RESOLVED_API"
    echo ""
    echo "  Next: open $RESOLVED_EXTERNAL and sign in (the first time, create your account)."
    echo "  The dashboard gives you one prompt to paste into your agent (Claude Code, Codex, Cursor, ...)."
    echo "  The agent installs the onecli command, asks you to approve once in the browser, and connects itself."
  else
    echo "  Dashboard:  http://$ONECLI_BIND_HOST:${ONECLI_APP_PORT:-10254}"
    echo "  Gateway:    http://$ONECLI_BIND_HOST:${ONECLI_GATEWAY_PORT:-10255}"
  fi
  echo ""
  echo "  Reaching OneCLI at another address (tunnel, proxy, domain)? Set ONECLI_EXTERNAL_URL in $INSTALL_DIR/.env"
  echo "  to the URL you browse to (http means ports; https means a proxy in front)."
  echo "  Sibling subdomains (app + api.<domain>) share the login automatically; BETTER_AUTH_COOKIE_DOMAIN pins or disables it."
  echo ""
  echo "  Compose file: $COMPOSE_FILE"
  echo ""
  echo "  To stop:   docker compose -p $PROJECT_NAME -f $COMPOSE_FILE down"
  echo "  To update: curl -fsSL https://onecli.sh/install | sh"
  echo ""
}

# Hidden verification hook: print which compose file a version resolves to.
if [ "$1" = "--print-compose-url" ]; then
  compose_url_for_version "${ONECLI_VERSION:-latest}"
  exit 0
fi

# Hidden verification hook: run only the bind-persist + external-URL
# provisioning against $HOME/.onecli/.env (no Docker needed), so tests can
# assert the persist/freeze/hint behavior file-wise.
if [ "$1" = "--provision-url-env" ]; then
  ONECLI_BIND_HOST=$(detect_bind_host)
  if [ -z "$ONECLI_BIND_HOST" ]; then
    echo "Error: Could not safely determine a bind address for OneCLI." >&2
    exit 1
  fi
  mkdir -p "$INSTALL_DIR"
  ensure_env_value ONECLI_BIND_HOST "$ONECLI_BIND_HOST"
  provision_external_url || exit 1
  provision_agent_proxy_address || exit 1
  exit 0
fi

# Hidden verification hook: provision only the database password against
# $HOME/.onecli/.env, so tests can assert it with a stub docker on PATH.
if [ "$1" = "--provision-postgres-password" ]; then
  mkdir -p "$INSTALL_DIR"
  provision_postgres_password
  exit 0
fi

# Hidden verification hook: print the addresses the stack would advertise.
if [ "$1" = "--print-resolved" ]; then
  ONECLI_BIND_HOST=$(detect_bind_host)
  resolve_display_urls
  echo "external=$RESOLVED_EXTERNAL"
  echo "api=$RESOLVED_API"
  echo "gateway=$RESOLVED_GATEWAY"
  exit 0
fi

main
