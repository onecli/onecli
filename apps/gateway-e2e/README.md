# @onecli/gateway-e2e

Black-box end-to-end tests for the OneCLI gateway.

These tests **spawn the real `onecli-gateway` binary** as a child process and drive it over
the wire as a proxy client. They import nothing from the gateway crate and assert only on
externally observable behavior — status lines, headers, response bodies, and what a stub
upstream actually received.

That is deliberate. The gateway is being restructured into a workspace of crates, which will
move essentially every file in it. A suite coupled to internals would break during that move
and protect nothing; a suite that only knows the wire protocol survives it and is exactly the
regression net the restructure needs.

## The edition model: two binaries, one project each

The binaries are edition-less; the runtime env selects behavior (the self-host default for both
projects, plus the local AES crypto backend: `SECRET_ENCRYPTION_KEY`, pinned by
`vitest.config.ts`).

- **The public binary** (`tests/`) is the open-source gateway: a plain self-host on
  the in-memory stores. `public-build.test.ts` seeds data for the private features and
  proves it changes nothing there, and that a shared-store-configured public gateway refuses to
  start.
- **The private binary** (`private/`, absent from the open-source build) has its private features
  always on (group principals, connection access limits, app availability, role rechecks, the org
  routes) and runs the shared stores (`SHARED_STORE_URL` set). `private-build.test.ts`
  is the twin of `public-build.test.ts`: same seeds, opposite outcome for the private
  features, the same outcome for the free surfaces.

The hosted key service's envelope format is unit-pinned outside this suite, on the
TypeScript side and the Rust side, over one committed fixture; only the live key-service
call is proven by deploys.

## Running locally

Two containers, then migrate, then run. Use `127.0.0.1` throughout, never `localhost`:
Node 17+ resolves `localhost` with `verbatim` DNS ordering and can answer `::1` first, which
fails to connect while other clients on the same host succeed.

```bash
# 1. Postgres. max_connections is raised because every test holds its own gateway
#    pool (up to 5) plus a Prisma client.
docker run -d --name gwe2e-db -p 5434:5432 \
  -e POSTGRES_USER=ci -e POSTGRES_PASSWORD=ci -e POSTGRES_DB=onecli \
  postgres:18-alpine -c max_connections=200

# 2. Redis: the private project runs the Redis-backed stores. The memory limit
#    is what the gateway sizes its room for kept calls by (a third of it), and
#    that room is counted for about an hour: with no limit named, a few runs
#    within the hour fill it and kept calls start to wait on their connections.
docker run -d --name gwe2e-redis -p 6379:6379 redis:7-alpine \
  redis-server --maxmemory 16gb

# 3. Create and migrate the template database the tests clone per test.
docker exec gwe2e-db psql -U ci -d onecli -c 'CREATE DATABASE onecli_e2e_template'
DATABASE_URL=postgresql://ci:ci@127.0.0.1:5434/onecli_e2e_template \
  pnpm --filter @onecli/db exec prisma migrate deploy

# 4. Run. `test:e2e` builds the gateway binary first; use `test:e2e:no-build`
#    to skip that when the binary is already current.
#
#    The script is deliberately NOT called `test`: the root `pnpm test` runs
#    `turbo run test`, and this suite must not drag containers and a cargo build
#    into everyone's default test command.
export E2E_ADMIN_DATABASE_URL=postgresql://ci:ci@127.0.0.1:5434/postgres
export E2E_TEMPLATE_DB=onecli_e2e_template
export E2E_SHARED_STORE_HOST=127.0.0.1
pnpm --filter @onecli/gateway-e2e test:e2e
```

Teardown: `docker rm -f gwe2e-db gwe2e-redis`.

On a Linux box with a host firewall (for example `ufw` with incoming traffic
denied), the Postgres scenes time out: their `psql` runs in a container and
reaches the gateway on the host through Docker's bridge. Let that bridge in
first: `sudo ufw allow in on docker0`.

### The real approval times

The normal run covers every decision a person or an agent makes. Two things
only time brings are opt-in, because the gateway has no setting that shortens
them: a kept call nobody answered in 15 minutes, and a call that cannot be
kept running out on its connection after 180 seconds. Run them with the same environment:

```bash
E2E_APPROVAL_EXPIRATION=1 pnpm --filter @onecli/gateway-e2e test:e2e:no-build tests/approval-expiration.test.ts
```

Together they take about twenty minutes. The HTTP client waits longer than the
gateway does, so each scene reads the gateway's own answer rather than a
client-side timeout.

### Kept calls and held calls

A call that needs a person's approval is **kept** when it can be: the gateway
stores it, answers `403 approval_pending` at once, and sends it itself when a
person approves. `tests/kept-calls.test.ts` pins that, and
`private/kept-calls-shared.test.ts` pins it across two gateway instances on one
Redis. A scene that only needs a card uses `keepRequest` (`src/proxy.ts`): it
sends the call, and its `collect()` sends the same call again after the
decision to read the outcome. The same call sent before a person answered is
told `approval_pending` again at once, so no connection of a kept call waits.

A call that cannot be kept (a body over 1 MiB, git, a model call, a read that
returns a secret) is **held** on its connection as before. A scene about a
waiting connection uses `startHeldRequest` with such a call, usually
`UNKEEPABLE_BODY`.

## Isolation

Two mechanisms, and both are required.

**Per-test databases** isolate schema and rows. `globalSetup` migrates a template once and
then freezes it with `ALLOW_CONNECTIONS false`, so no session can block a clone and no test
can mutate the source of truth. Each test clones it with `CREATE DATABASE … TEMPLATE …`.

**Per-test unique ids** isolate Redis, which per-test databases do _not_. Redis is a single
shared instance and is never flushed between tests. The gateway keys its connect cache as
`connect:v15:{org}:{vault}:{session}:{host}` with a 60-second TTL, and its rate-limit counters as
`rate:{org}:{vault}:{rule}:{window}`, so distinct org/vault/session ids are the
only thing separating one test's cached state from another's. Every id derives from a
per-test nonce, and the fixture builder deliberately exposes no way to pin one. A fresh nonce
per run also means a re-run never inherits its own still-live cache entries.

## What it covers, and what it deliberately does not

Every test asserts externally observable behavior only — a status line, a header, a JSON
body, or what the stub upstream actually received. That is what lets the suite survive having
every file underneath it moved.

Three properties are worth calling out because nothing else in the repo guards them, and all
fail **open**: a regression in any of them is silent, and every other test stays green:

- **`has_injections`** (`apps/gateway/crates/proxy/src/forward.rs`) feeds the deny-by-default carve. If it goes
  false, every Default-Rule Block stops enforcing. Pinned by the pair in `policy.test.ts` — same
  org default rule, permitted credential present vs absent.
- **A session's services**: a service is injected only when the vault's rules pick it AND
  the agent session lists it. Pinned by `session-services.test.ts`. The silent-vacuity trap:
  a world that seeds credentials but forgets `permitAll` (or rules that permit), or sets
  `lists: "none"`, makes every injection assertion pass against a gateway that injects
  nothing at all. Say `permitAll`, and leave `lists` at its default (everything seeded).
- **`needs_body_buffer`** (`apps/gateway/crates/policy-engine/src/enforce.rs`) feeds body buffering. If the body
  is not buffered, a `body contains` block rule sees `None` and never matches. Pinned by the
  pair in `policy.test.ts` — same rule, body with and without the value.

The Rust corpus tests already pin the _evaluator's_ semantics against a `PolicyRequest`. What
they cannot see is whether the gateway populates that request correctly, which is precisely
what these pairs assert.

Known gaps, all deliberate:

- **No WebSocket idle timeout.** `WS_IDLE_TIMEOUT` is ten minutes and is not configurable, so
  covering it would mean either a ten-minute test or a knob added purely for the test. The
  rest of the WebSocket surface — the handshake, header filtering, credential injection,
  bidirectional piping and the non-101 passthrough — is covered against a live stub.
- **No provider-catalog host logic.** Fixtures use generic secrets on `127.0.0.1`, so the
  catalog's host-coverage rules are not exercised.
- **No app-connection injection reaching an upstream over TLS.** Provider hosts cannot be
  redirected to a local stub: no `host_rewrite` is set by any provider, and the HTTP client
  installs no DNS override. The exceptions are `oauth-refresh.test.ts` and
  `credential-refresh.test.ts`: they point the gateway's outbound clients at a recording
  forward proxy (`src/forward-proxy.ts`, via `HTTPS_PROXY`/`HTTP_PROXY`), which counts
  token-refresh attempts as refused `CONNECT`s and reads the credential injected into a
  plain-`http://` request. No request reaches the provider, but the gateway does look the
  target's name up first, so these tests depend on the machine's resolver (see the note in
  `src/forward-proxy.ts`). A full run can therefore fail with
  `504 destination_lookup_timeout` when the machine's name lookups are slow: the harness sends
  such a request once more, and the run's last line counts the retries and names the hosts
  (`[e2e] proxy requests retried after a name lookup timeout: 2 (api.example.com, ...)`).
  When you see that code in a failure, run the suite again. A client-credentials connection stores its
  own token URL, so `credential-refresh.test.ts` also completes a real re-mint against a
  local stub (exempted with `NO_PROXY`). The resolution outcomes (ambiguity, not-found) are
  covered elsewhere, since they answer before any socket opens.
- **No approval timeout in the default run.** The opt-in suite above waits out
  the real 15 minutes of a kept call and the real 180 seconds of a connection.
- **No live key-service decryption.** The hosted key service is deployment plumbing; its envelope format
  is unit-pinned cross-language (see above), and the live AWS round-trip is proven by cloud
  deploys, not this suite.

Tests that name a real provider hostname (`gmail.googleapis.com`) still make no network calls:
they assert an arm that answers before egress. Where a test needs a host that must _never_
resolve even if that changed, it uses `.invalid`.

## Shutdown tests

`shutdown.test.ts` drives the real SIGTERM/SIGINT path, so it uses
`gw.terminate()` rather than `stop()`. The distinction matters:

- **`stop()` is a fast kill** — SIGTERM, a 250 ms grace, then SIGKILL. It is what
  teardown uses on every scenario, and it deliberately does not wait for a
  drain: 70+ gateways each paying seconds of drain would dominate the suite.
- **`terminate()` observes the drain** — it resolves on the child's `close`
  event with `{code, signal, durationMs}`, so a test can assert the process
  exited itself (`code 0`, `signal null`) rather than being killed, and how long
  it took.

Tests can shorten the drain with `GATEWAY_SHUTDOWN_TIMEOUT_SECS` (default 5s)
via `startGateway({ env: … })`.

## Debugging a failure

Set `GATEWAY_E2E_KEEP_DB=1` to skip the per-test `DROP DATABASE` and print the connection
URL, so you can inspect the exact state a test left behind.

The gateway's captured stdout and stderr are attached to failures. It runs with
`LOG_FORMAT=json`, so those lines are structured and greppable.

## The one coupling to the gateway

The suite imports no gateway code, but it does read a few things out of the
gateway's **structured log**: the `starting onecli-gateway` line (to confirm the
binary really booted the edition the test meant to start), the `listening for
connections` line's `addr` field (to discover the port chosen by `--port 0`),
and — in `shutdown.test.ts` only — the `shutdown started` and `drain complete`
messages, which pin that a signal starts a real drain rather than the process
merely dying. It runs the child with `LOG_FORMAT=json` for exactly this reason.

Scenes read more of the log, to prove what the wire cannot show: why the
gateway refused or closed something (`connect refused: not a session's token`
and its `family` field, `WebSocket closed: its session stopped`,
`tunnel closed: its session stopped`, a session's `"kind":"stopped"`, the
`auth_method` a key is logged with), and that a secret never reaches a log
line. They read it through `waitForLog(` and `logs()`: search the suite for
those two to find every message a scene names.

Renaming any of these messages or fields, dropping the `addr` field, or
changing the `edition` value will break the suite in a way that looks nothing
like the cause. If you touch a log line, search the suite for its words and run
it.
