# Self-hosting OneCLI

The [README Quick Start](../README.md#quick-start) covers the install
script. This page holds everything else you need to run OneCLI yourself:
setup from a clone, raw compose, version pinning, registration rules, and
upgrade notes.

## Install script

One command, and all it needs is Docker with Compose 2.24 or newer. It
writes its configuration to `~/.onecli/.env`:

```bash
curl -fsSL https://onecli.sh/install | sh
```

## From a clone

Use this to read the code first, or to build the images yourself. The setup
wizard needs the same Docker, plus pnpm and Node.js 22.20+ or 24.5+:

```bash
git clone https://github.com/onecli/onecli.git && cd onecli
pnpm install
pnpm run setup
```

It asks whether to run the published images or build them from your clone,
and how you will reach OneCLI. It writes its configuration to `docker/.env`.

## Raw Docker Compose

Put the required secrets in `docker/.env` (**beside the compose
file**, which is where compose reads them), then bring it up:

```bash
git clone https://github.com/onecli/onecli.git && cd onecli/docker
cat > .env <<EOF
SECRET_ENCRYPTION_KEY=$(head -c 32 /dev/urandom | base64)
GATEWAY_INTERNAL_SECRET=$(head -c 32 /dev/urandom | base64)
CREDENTIAL_PEPPER_SECRET=$(head -c 32 /dev/urandom | base64)
BETTER_AUTH_SECRET=$(head -c 32 /dev/urandom | base64)
POSTGRES_PASSWORD=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
EOF
chmod 600 .env
docker compose up -d --wait
```

Write `.env` once. The database keeps the `POSTGRES_PASSWORD` it was first
made with, so a new value on a kept volume stops `migrations` with `P1000:
Authentication failed`. To start over, run `docker compose down -v` first
(it deletes the data); to change the password, see
[The database password](#the-database-password).

Open **http://localhost:10254** (on Linux, the address `ONECLI_BIND_HOST`
sets; without one, compose publishes on 127.0.0.1), create your account,
then make a vault, add the services an agent should use, and start an
agent session for it. On rootless Podman or Docker, a sibling container
cannot open that loopback address. See
[Rootless containers](#rootless-containers). (Keep
`SECRET_ENCRYPTION_KEY` safe — it encrypts your stored secrets.)

## Kubernetes (Helm)

To self-host on Kubernetes, install the Helm chart at
`oci://ghcr.io/onecli/charts/onecli`. It is published with every release,
beside the images it pulls and with the same version number. It runs the
same images as compose. Amazon EKS is the reference platform; any Kubernetes 1.30+ with a
NetworkPolicy-enforcing CNI works.

```sh
kubectl create namespace onecli
kubectl -n onecli create secret generic onecli-secrets \
  --from-literal=BETTER_AUTH_SECRET="$(head -c 32 /dev/urandom | base64)" \
  --from-literal=SECRET_ENCRYPTION_KEY="$(head -c 32 /dev/urandom | base64)" \
  --from-literal=GATEWAY_INTERNAL_SECRET="$(head -c 32 /dev/urandom | base64)" \
  --from-literal=CREDENTIAL_PEPPER_SECRET="$(head -c 32 /dev/urandom | base64)"
helm install onecli oci://ghcr.io/onecli/charts/onecli --namespace onecli \
  --set externalUrl=https://onecli.example.com \
  --set secrets.existingSecret=onecli-secrets \
  --set httpRoute.enabled=true --set 'httpRoute.parentRefs[0].name=my-gateway'
```

That is an evaluation install on the chart's bundled PostgreSQL. For
production, bring your own database (`database.enabled=false` and
`database.external.existingSecret`). The chart's
[README](../charts/onecli/README.md) covers secrets, the database, routing
(Gateway API or Ingress), EKS prerequisites, the gateway CA, and upgrades. Every parameter, with its
default and a description, is in [`values.yaml`](../charts/onecli/values.yaml).

## Upgrading

Re-run the front door you installed with. Both refresh every image and
restart the stack on it:

```bash
# Installed with the one-liner:
curl -fsSL https://onecli.sh/install | sh

# Installed from a checkout (the wizard runs what your working tree contains,
# so update it first):
git pull && pnpm install && pnpm run setup --upgrade
```

Both pull the images before they stop anything, so when a pull fails, the
install you have keeps running. The one exception is an install from before
3.2 whose database does not answer: the one-liner has to start it again to
see whether it needs 3.1.0 first, so it fetches 3.1.0 after the stop.

### From a release before 3.2

OneCLI 3.2 needs every vault moved to the 3.0 model, and its database
upgrade refuses one that was not, changing nothing. The one-liner checks
first. When the database is from 1.x, 2.x, or a 3.0 or 3.1 install whose
vault move never ran, it runs OneCLI 3.1.0 and its vault move, then goes on
to the version you asked for. When the move refuses an organization, it
prints why and stops with the database at 3.1.0, which still runs
(`ONECLI_VERSION=3.1.0`). The same run gives the gateway its certificate
files, which the pre-2.0 image wrote as another user.

The checkout's `pnpm run setup --upgrade` does not take this step yet. Run
such an install at 3.1.0 first, then the move, from `docker/`:
`docker compose exec api node apps/api-server/dist/vault-move.mjs --apply`.

### Chat apps over MCP

A chat app can now connect to a vault over MCP. An install that upgrades
keeps working as it is. In ports mode there is nothing to do. In
proxy mode, MCP works once your reverse proxy sends three more paths to the
api: `/mcp`, `/.well-known/oauth-authorization-server` and
`/.well-known/oauth-protected-resource` with everything under it. Copy them
from the configs in [Reverse proxy](#reverse-proxy-proxy-mode). The Helm
chart's Ingress and HTTPRoute already send them.

### The database password

The bundled PostgreSQL is reachable only on the compose network: no host
port is published. New installs get a generated `POSTGRES_PASSWORD` in
`docker/.env`. An install made before that keeps the password its database
was made with (`onecli`), and the upgrade writes it into `.env`. To change
it, set the new value in the database first, then in `.env`, then restart:

```bash
cd docker   # ~/.onecli for the one-liner install
NEW=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
docker compose exec postgres psql -U onecli -d onecli -c "ALTER USER onecli PASSWORD '$NEW'"
echo "$NEW"   # put this in .env as POSTGRES_PASSWORD, replacing onecli
docker compose up -d --wait
```

To reach the database by hand, use `docker compose exec postgres psql -U
onecli -d onecli`: port 5432 is no longer published on the host.

## Pinning versions

Every service image defaults to `:latest`, and re-running either front door
moves an unpinned install to the newest published images. For anything you
intend to keep running, pin one release in the same `.env` —
`ONECLI_VERSION=2.0.0` pins all services at once (bare semver, no `v` prefix:
that is how the images are tagged). Neither front door ever writes or changes
`ONECLI_VERSION` for you.

Where the two doors differ, and it matters: `pnpm run setup` reads the pin from
`docker/.env` and honors it. The install script instead exports
`ONECLI_VERSION=latest` for its own run, and an exported value beats the `.env`
file in Compose interpolation — so an `.env`-only pin does **not** survive
`curl … | sh`, and re-running it would move a pinned install (including the
`migrations` image, which rolls the schema forward irreversibly). A pinned
install has two safe upgrade routes:

```bash
# Move the pin deliberately, through the installer:
export ONECLI_VERSION=2.1.0
curl -fsSL https://onecli.sh/install | sh

# Or stay on the pin and just restart, editing ~/.onecli/.env by hand:
docker compose -p onecli -f ~/.onecli/docker-compose.yml up -d
```

On every `up`, a one-shot
`migrations` service (its own small image, `onecli-migrations`, pinned by the
same `ONECLI_VERSION` so schema and code always move together) applies any
pending database migrations before the api starts (view its output with
`docker compose logs migrations`; re-run it with
`docker compose up -d` or explicitly `docker compose run --rm migrations`). If
a migration fails, the stack refuses to start rather than serving against a
half-migrated schema — fix the cause, then `up -d` again. Re-running the
installer also refreshes the compose file itself, so the stack topology stays
current alongside the images.

## Verifying images

Every image a release publishes is signed, and the signature can be checked
before you run it. The signing is keyless: there is no OneCLI key to trust or
rotate. The signature's certificate names the workflow that built the image
(`publish.yml` in `onecli/onecli`, on a release tag), and the check below
fails unless that is who signed it. Use
[cosign](https://docs.sigstore.dev/cosign/system_config/installation/) 3 or
newer:

```bash
cosign verify ghcr.io/onecli/onecli-gateway:<version> \
  --certificate-identity-regexp '^https://github.com/onecli/onecli/\.github/workflows/publish\.yml@refs/tags/v' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
```

Run it once per image you pull: `onecli-web`, `onecli-gateway`, `onecli-api`
and `onecli-migrations`. A tag can be moved and a digest cannot, so to be
sure you run exactly what you checked, verify and pull by digest
(`ghcr.io/onecli/onecli-gateway@sha256:<digest>`) instead of by tag. Images
published before signing was added have no signature, and the command fails
on them.

Each image also carries a list of the packages inside it (an SBOM, in SPDX
format) and a record of how it was built (the source commit, the workflow and
the build inputs). Both are stored beside the image and covered by the same
signature, because the signed digest names them:

```bash
docker buildx imagetools inspect ghcr.io/onecli/onecli-gateway:<version> \
  --format '{{ json .SBOM }}'
docker buildx imagetools inspect ghcr.io/onecli/onecli-gateway:<version> \
  --format '{{ json .Provenance }}'
```

## Accounts and registration

The first visit asks you to **create an account**, with an email and a
password. That person owns the instance. A self-hosted install has one
person: once it has its owner, every other sign-up is refused with "This
OneCLI has its owner." Run OneCLI Cloud for a team. An install upgraded
from 2.x keeps every account it already had; only new sign-ups are refused.
(One more refusal: sign-ups are blocked during a pre-2.0 upgrade window
until the legacy account is adopted.)

Setting `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` adds a "Continue with
Google" button beside the password form (redirect URI:
`<API_URL>/auth/callback/google`).

You can change your password any time from **Account → Preferences**, which
also signs out every other session.

## Upgrading from a pre-login release

Your existing organization, vaults, agent sessions and API keys move to the
account you create — nothing to migrate by hand. **Register immediately
after upgrading**: the old install's data is handed to the first account
that registers, so on a reachable host don't let a stranger get there first
(that release let in anyone who could reach it; creating your account is
what ends that). If your `.env` still sets `NEXTAUTH_SECRET`, rename it to
`BETTER_AUTH_SECRET`; everyone signs in again once.

## Configuration

| Variable                                                      | Description                                                                                                                                                                                                                                                                                                            | Default                           |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------- |
| `DATABASE_URL`                                                | PostgreSQL connection string                                                                                                                                                                                                                                                                                           | Written by `pnpm dev`             |
| `BETTER_AUTH_SECRET`                                          | Signs session cookies                                                                                                                                                                                                                                                                                                  | Generated by `pnpm dev`/setup     |
| `SECRET_ENCRYPTION_KEY`                                       | AES-256-GCM key for stored secrets                                                                                                                                                                                                                                                                                     | Generated by `pnpm dev`/setup     |
| `SECRET_ENCRYPTION_FORMAT`                                    | Format new stored values are written in: `v2`, or `v1` while a release from before v2 still runs beside this one. Every format is always read. Same value on the api, web and gateway                                                                                                                                  | `v2`                              |
| `SECRET_ENCRYPTION_KEYS_OLD`                                  | Earlier values of `SECRET_ENCRYPTION_KEY`, comma-separated, set only while rotating it (see below). Same value on the api, web and gateway                                                                                                                                                                             | unset                             |
| `GATEWAY_INTERNAL_SECRET`                                     | Authenticates the gateway and the API to each other. At least 32 characters: with a shorter one the gateway refuses the API's cache flush, and both log a warning at start                                                                                                                                             | Generated by `pnpm dev`/setup     |
| `CREDENTIAL_PEPPER_SECRET`                                    | Hashes stored keys and session tokens. At least 32 characters. Same value on the api and gateway. Losing it signs out every key                                                                                                                                                                                        | Generated by `pnpm dev`/setup     |
| `CREDENTIAL_PEPPER_SECRET_OLD`                                | Earlier values of `CREDENTIAL_PEPPER_SECRET`, comma-separated, kept while rotating it: keys hashed under them still work and are rehashed on use                                                                                                                                                                       | unset                             |
| `ONECLI_TRUSTED_PROXIES`                                      | Reverse proxies whose `X-Forwarded-For` the api believes (addresses or CIDRs). `none` believes none. A list replaces the default                                                                                                                                                                                       | a proxy on this host              |
| `ONECLI_MCP_URL`                                              | Optional: the public origin chat apps reach the MCP endpoint at (`https://mcp.example.com`, no path), when it is not the api's. Your proxy sends that host to the api (`:10256`). On Kubernetes, set it through `api.extraEnv`                                                                                         | the api's origin                  |
| `ONECLI_AGENT_PROXY_SCHEME`, `ONECLI_AGENT_PROXY_TLS_ADDRESS` | How agent sessions reach the gateway: `http`, or `https` when the gateway ends TLS for agents, then at the TLS address if set                                                                                                                                                                                          | `http`, unset                     |
| `GATEWAY_UPSTREAM_HEADER_TIMEOUT_SECS`                        | Bound on the gateway's wait for upstream response headers                                                                                                                                                                                                                                                              | `300`                             |
| `GATEWAY_ALLOW_PRIVATE_DESTINATIONS`                          | Internal destinations agents may reach through the gateway (CIDRs, IPs, hostnames, `*.suffix`). Private, loopback and link-local addresses are refused unless listed; cloud-metadata addresses open only by exact IP                                                                                                   | unset (all internal refused)      |
| `GATEWAY_TLS_CERT_FILE`, `GATEWAY_TLS_KEY_FILE`               | TLS on the agent port: a certificate and key (PEM paths inside the gateway container) for the name agents reach the gateway by. Set both or neither. Read again every 5 s. Once set, a session's token is taken over `https://` only. Docker Compose only: the Helm chart cannot serve it yet                          | unset (plain: keep 10255 private) |
| `GATEWAY_DISABLE_POST_QUANTUM_KEY_EXCHANGE`                   | `true` takes the hybrid post-quantum group X25519MLKEM768 out of the gateway's TLS handshakes, leaving the classical groups. Only for a host, or a device on the way to it, that resets the larger handshake: the gateway then answers 502 "closed the connection during the TLS handshake"                            | unset (hybrid group offered)      |
| `GATEWAY_FORWARDED_PORT`                                      | A second port for a reverse proxy that ends TLS in front of the address form. There, the last `X-Forwarded-For` value is the client and a last `X-Forwarded-Proto: https` counts as TLS; proxy requests are refused. Point your reverse proxy here, never expose it                                                    | unset (no second port)            |
| `GATEWAY_INTERNAL_PORT`                                       | A port for the API's own calls inside a private network where nothing sends a PROXY header. Only the gateway's own routes are served there: proxy requests and the address form are refused, no forwarded header is trusted, and each route checks its own secret. Point `GATEWAY_INTERNAL_URL` at it, never expose it | unset (no internal port)          |
| `ONECLI_MCP_GATEWAY_URL`                                      | Optional: the gateway address the MCP endpoint sends a chat app's calls to, as the api reaches it (`http://gateway:10255`, no path). Those calls use the address form, which the internal port refuses: set it when `GATEWAY_INTERNAL_URL` is that port and agents use plain http                                      | unset (the api chooses)           |
| `BITWARDEN_SERVER_URL`                                        | Optional: a self-hosted Bitwarden server the gateway reads secrets from (`https://vault.example.com`), instead of Bitwarden's cloud. `https` only, with a certificate from a public authority. On Kubernetes, set it through `gateway.extraEnv`                                                                        | unset (Bitwarden's cloud)         |
| `GOOGLE_CLIENT_ID`                                            | Optional: adds a Google sign-in button                                                                                                                                                                                                                                                                                 | unset                             |
| `GOOGLE_CLIENT_SECRET`                                        | Optional: the Google OAuth client secret                                                                                                                                                                                                                                                                               | unset                             |

Every required value is generated for you — by `pnpm dev` into `.env` for
development, by `pnpm run setup` into `docker/.env` for a self-host stack,
and by the install script into `~/.onecli/.env`. `.env.example` documents
the optional settings.

With a database of your own, let the api reach it directly or through a
pooler in session mode. The dashboard shows new requests as they happen by
listening on one PostgreSQL connection per api process, and a pooler in
transaction mode does not carry that: everything else works, but new
requests show only when a page is opened or returned to.

## Rotating the encryption key

`SECRET_ENCRYPTION_KEY` encrypts every stored secret. To replace it:

1. **Move old formats first.** Run the re-encrypt pass from the API image
   (`node apps/api-server/dist/ciphertext-rewrap.mjs`, a dry run, then
   with `--apply`) until its report says
   `old 3-part format left, over every table: 0`. A value in the format
   from before v2 names no key, so after a rotation it opens with the
   current key only and would be lost with the old one.
2. **Add the new key.** Generate one (`head -c 32 /dev/urandom | base64`).
   Set it as `SECRET_ENCRYPTION_KEY`, and set the old value as
   `SECRET_ENCRYPTION_KEYS_OLD` (comma-separated if there are several).
   Give the api, web and gateway the same two values and restart them.
   New values are sealed under the new key, and values under the old key
   still open.
3. **Move every value to the new key.** Run the pass again with `--apply`
   until it exits 0 and says `under an older key, over every table: 0`.
4. **Wait at least 60 seconds**, then remove `SECRET_ENCRYPTION_KEYS_OLD`
   and restart. The gateway caches stored values for up to 60 seconds, so
   for that long it can still hold a value under the old key.

A bad `SECRET_ENCRYPTION_KEYS_OLD` stops the api and the gateway at start,
naming the entry's place and never its value.

On Kubernetes the chart has no value for it: set it on the api and the
gateway through `api.extraEnv` and `gateway.extraEnv`, from a Secret. The
chart's web container takes no extra environment.

## Networking: one URL, two modes

`ONECLI_EXTERNAL_URL` is the one networking variable most installs set: the
URL people open OneCLI at. Every other address derives from it by one rule:

- **`http://…` means ports mode.** The api and gateway are advertised on the
  same host, on their own ports (`10256` / `10255` by default).
- **`https://…` means proxy mode.** One origin; your reverse proxy terminates
  TLS and routes `/v1`, `/v2`, `/mcp`, `/auth` and the api's files at the
  root (`/auth.md`, `/.well-known/oauth-authorization-server`,
  `/.well-known/oauth-protected-resource` and what is under it) to the api
  (`:10256`) and `/gw/*` (prefix-stripped) to the gateway (`:10255`);
  everything else goes to the dashboard (`:10254`). One exception: the
  dashboard's sign-in pages also live under `/auth`, so those page paths go
  to the dashboard (by path only; the dashboard forwards the one form submit
  on them to the api itself). See [Reverse proxy](#reverse-proxy-proxy-mode)
  for configs that handle it.

The cookie `Secure` flag, OAuth redirect URIs, the CLI's api-host, install
snippets, emails, Slack buttons, and the links the gateway hands agents all
follow from it. Unset means `http://localhost:10254` — correct for a laptop
and for tunnel access.

`ONECLI_BIND_HOST` is the separate, listen-only knob: which interface the
published ports bind on. The installers detect and persist it; it never
shapes a URL.

### Scenarios

| Scenario                                              | What to set                                                                                                                                                                                                              |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Laptop / trying it out                                | Nothing                                                                                                                                                                                                                  |
| Agent in a sibling rootless container                 | Keep `ONECLI_BIND_HOST=127.0.0.1` and start the client with `pasta:--map-host-loopback,169.254.1.2`. See [Rootless containers](#rootless-containers). Do not switch the bind to `0.0.0.0` unless a firewall is in front. |
| Isolated VM reached via a tunnel (`ssh -L`, SSM, IAP) | Nothing — localhost is the correct advertised address; forward ports 10254, 10255 and 10256                                                                                                                              |
| Permanent machine on a LAN                            | `ONECLI_EXTERNAL_URL=http://192.168.1.20:10254` and `ONECLI_BIND_HOST=0.0.0.0` (or run the wizard, which asks both questions)                                                                                            |
| Public domain behind a TLS proxy                      | `ONECLI_EXTERNAL_URL=https://onecli.example.com` — bind stays local, the proxy connects from the same host                                                                                                               |
| Split hosts (app + api domains)                       | `ONECLI_EXTERNAL_URL=https://app.example.com` plus the `API_URL=https://api.example.com` override                                                                                                                        |
| Reachable at two addresses (IP + DNS name)            | Add the second one to `ONECLI_TRUSTED_ORIGINS` (comma-separated) — it is what lets a browser on that address sign in and call the API and the gateway                                                                    |

Legacy names keep working forever: `APP_URL` is a read-alias of the canonical
URL (it never derives the api/gateway origins — set those explicitly with
it), `API_URL`/`GATEWAY_API_URL` remain per-origin overrides, and
`GATEWAY_BASE_URL` still feeds the agent proxy address under its new name,
`ONECLI_AGENT_PROXY_ADDRESS`.

Two more are internal, not advertised: `GATEWAY_INTERNAL_URL` (where the
api and dashboard reach the gateway for cache flushes) and `API_INTERNAL_URL`
(where the dashboard reaches the api to forward form submits that land on
its own sign-in page paths). Both default to the public origin, which is
right on a single host; compose points them at the service names.

### Tunnel access (no ingress)

Services bind to localhost (or the docker bridge) by default, so a VM with no
open ports is a first-class deployment: forward the three ports and browse
`http://localhost:10254`.

```sh
ssh -N -L 10254:127.0.0.1:10254 -L 10255:127.0.0.1:10255 -L 10256:127.0.0.1:10256 user@vm
```

On a bare-metal Linux VM the ports bind to the docker bridge address instead
of loopback (so containers on the host can reach the gateway proxy) — the
install's success output and `~/.onecli/.env` record the exact address to
target in `-L`.

### Rootless containers

Rootless Podman and rootless Docker have no `docker0` bridge. Ports bound
to `127.0.0.1` answer on the host and through a tunnel. They do not answer
from a sibling container. That runtime forwards the container's gateway
address to the host's other interfaces, not to the host's loopback, so
`curl http://host.containers.internal:10255/` inside the container is
connection refused while the same port on the host is open.

The installers leave the bind alone. They never set `ONECLI_BIND_HOST` to
`0.0.0.0` to paper over this. When the host is rootless Linux with no
`docker0` address and the bind is loopback, `pnpm run setup` and
`scripts/install.sh` print a warning and keep the bind. When they cannot
see a safe bind, they stop and ask you to set `ONECLI_BIND_HOST` yourself.

Keep the gateway on loopback and teach the client container to reach it.
Podman passes `--map-guest-addr 169.254.1.2` so `host.containers.internal`
is that address, and it passes `--no-map-gw`, so the address reaches the
host but not a service bound only to loopback. Map that address onto the
host's loopback (the address is the one in `man podman-run`; if you changed
`--map-guest-addr`, pass your address instead):

```sh
podman run --rm --network=pasta:--map-host-loopback,169.254.1.2 alpine \
  wget -qO- --timeout=3 http://host.containers.internal:10255/
```

The api listens on port 10256 and publishes on the same `ONECLI_BIND_HOST`
as the dashboard (10254) and the gateway (10255). That port is the admin
API. Keep it on loopback with the other two. A bind that opens those ports
on the LAN opens the admin API as well.

Rootless Docker has the same loopback limit and no `--network=pasta:` flag.
`docker run --network=pasta:...` is a Podman option, not a Docker one. Keep
the bind on loopback, or set `ONECLI_BIND_HOST` yourself. OneCLI will not
switch it to `0.0.0.0`.

Publishing the ports on a network is a separate choice, and you type it.
`ONECLI_BIND_HOST=192.168.1.20` is reachable from the container and from
every other host on that LAN. `ONECLI_BIND_HOST=0.0.0.0` is reachable from
anywhere the host's firewall allows, so put a firewall or a proxy in front
before you use it. Neither value is written unless you set it.

### Reverse proxy (proxy mode)

`/auth` is shared. The api serves the sign-in endpoints under it (sign-in,
sign-up, sessions, the OAuth callback), and the dashboard serves its sign-in
pages there: `/auth/login`, `/auth/signup`, `/auth/cli`,
`/auth/forgot-password` and `/auth/reset-password`. Send those five paths
(and anything under `/auth/login/`) to the dashboard and everything else
under `/auth` to the api. The rule is by path only: the one form that
submits to a page path (the reset-password form posts to
`/auth/reset-password`, which the api answers) is forwarded to the api by
the dashboard itself, server-side over `API_INTERNAL_URL` (compose sets it;
unset, the dashboard uses the public api origin). Routing all of `/auth` to
the api returns 404 for the sign-in pages.

The api also serves two files at the root for agents: `/auth.md`, which
tells an agent how to get its own credential (the sign-in pages link it),
and `/.well-known/oauth-protected-resource`, which every 401 from the api
points to. Send both to the api too, or they reach the dashboard and answer 404.

Chat apps (ChatGPT, Claude, Codex, VS Code) connect to a vault over MCP, at
`/mcp`. Send these to the api:

- `/mcp` and everything under it.
- `/.well-known/oauth-authorization-server`, the exact path.
- `/.well-known/oauth-protected-resource` and everything under it.

`/authorize` is a dashboard page, where a person approves the chat app. It
needs no rule: leave it with the dashboard.

Caddy:

```caddy
onecli.example.com {
    @dashboard_auth {
        path /auth/login /auth/login/* /auth/signup /auth/cli /auth/forgot-password /auth/reset-password
    }
    handle @dashboard_auth {
        reverse_proxy 127.0.0.1:10254
    }
    @api_paths {
        path /auth.md /mcp /.well-known/oauth-authorization-server /.well-known/oauth-protected-resource*
    }
    handle @api_paths {
        reverse_proxy 127.0.0.1:10256
    }
    handle /v1/* {
        reverse_proxy 127.0.0.1:10256
    }
    handle /v2/* {
        reverse_proxy 127.0.0.1:10256
    }
    handle /mcp/* {
        reverse_proxy 127.0.0.1:10256
    }
    handle /auth/* {
        reverse_proxy 127.0.0.1:10256
    }
    handle_path /gw/* {
        reverse_proxy 127.0.0.1:10255
    }
    handle {
        reverse_proxy 127.0.0.1:10254
    }
}
```

nginx (the `/gw/` trailing slash performs the prefix strip; buffering is off
so token streams and the approvals long-poll flow; nginx's 1 MB default body
limit would reject attachment uploads). Keep `http2 on`: when proxy mode is
served over HTTP/1.1, the sign-in page re-requests the session about 170 times
per load and trips the api's rate limit; over HTTP/2 it asks once. On nginx
older than 1.25.1, write `listen 443 ssl http2;`
instead. `X-Forwarded-For` is set to the connecting address rather than
appended to. The api's sign-in rate limits key on it: with an appended header,
better-auth cannot tell which entry to trust and puts every caller in one
shared bucket, and a limiter that reads the first entry would take a value the
client chose. Caddy sets it the same way by default.

```nginx
server {
    listen 443 ssl;
    http2 on;
    server_name onecli.example.com;
    ssl_certificate     /etc/ssl/onecli.example.com.crt;
    ssl_certificate_key /etc/ssl/onecli.example.com.key;

    client_max_body_size 32m;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $remote_addr;

    location ~ ^/auth/(login(/.*)?|signup|cli|forgot-password|reset-password)$ {
        proxy_pass http://127.0.0.1:10254;
    }
    location /v1/ { proxy_pass http://127.0.0.1:10256; proxy_buffering off; }
    location /v2/ { proxy_pass http://127.0.0.1:10256; proxy_buffering off; }
    location /mcp/ { proxy_pass http://127.0.0.1:10256; proxy_buffering off; }
    location = /mcp { proxy_pass http://127.0.0.1:10256; proxy_buffering off; }
    location /auth/ { proxy_pass http://127.0.0.1:10256; }
    location = /auth.md { proxy_pass http://127.0.0.1:10256; }
    location = /.well-known/oauth-authorization-server { proxy_pass http://127.0.0.1:10256; }
    location /.well-known/oauth-protected-resource { proxy_pass http://127.0.0.1:10256; }
    location /gw/ { proxy_pass http://127.0.0.1:10255/; proxy_buffering off; }
    location / { proxy_pass http://127.0.0.1:10254; }
}
```

`scripts/self-hosting-docs.test.mjs` checks both configs against the
dashboard's `/auth` pages and the api's routes, so a new sign-in page or a
new api path cannot silently fall out of them.

The dashboard shows new requests as they happen over one long answer,
`GET /v2/changes`. Both configs above pass it on as it comes. Behind another
proxy or load balancer, turn response buffering off for `/v2/` and keep its
idle timeout above 25 seconds, which is how often the api writes a line to
keep the connection open.

An MCP tool call that waits for a person to approve it is one long answer
too. It can stay open for up to 190 seconds, and the api writes a line every
15 seconds. Turn response buffering off for `/mcp` as well.

The gateway's CONNECT proxy (agent traffic) is raw TCP on `:10255` and cannot
sit behind a path-routing HTTP proxy: agents on other machines need that port
reachable directly (a VPN is the recommended transport), with
`ONECLI_AGENT_PROXY_ADDRESS=onecli.example.com:10255` when the control plane
hands out remote containers.
