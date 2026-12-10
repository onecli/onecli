# Vault Integration

Connect an external password manager to a OneCLI vault so the gateway can inject credentials on demand, without storing them on the server. Each vault has its own connections: connect a password manager to every vault whose agent sessions should use it. The two providers reach a session in different ways. Bitwarden serves only a session that lists it. 1Password needs no listing: a session that has a key that points at 1Password gets its value. Two providers are supported, with different models:

- **[Bitwarden](https://bitwarden.com)** (via the [Agent Access SDK](https://github.com/bitwarden/agent-access)): an on-demand fallback. When no service in the OneCLI vault matches a request's host, and the session lists Bitwarden, the gateway asks your Bitwarden vault for a credential by domain.
- **[1Password](https://1password.com)** (via a Service Account): a value source for explicit keys. A key can reference `op://vault/item/field` instead of storing an encrypted value, and the gateway resolves the reference at request time.

Most of this page covers the Bitwarden flow. See [1Password](#1password) below for its setup.

## How It Works

1. You pair your Bitwarden desktop app with a OneCLI vault (one-time setup)
2. When an agent session that lists Bitwarden makes an HTTPS request and no service in the vault matches its host, the gateway asks your Bitwarden vault for a credential
3. Bitwarden searches by domain/URI and returns the match through an encrypted channel
4. The gateway injects the credential as a header (e.g. `x-api-key` for Anthropic, `Authorization: Bearer` for others) and forwards the request
5. The credential is cached in memory for 60 seconds, then discarded

Credentials never hit disk or the database. Bitwarden is a fallback: the vault's own services always take priority. It never stands in for a service the vault has for that host and the session was not given.

## Prerequisites

- OneCLI running, hosted or self-hosted
- An agent session on the vault that lists Bitwarden. Start it after pairing (step 2): tick Bitwarden's row under **Password managers** in **New agent session**, on the vault's **Agent sessions** page, or pass `--sources bitwarden` to `onecli connect --vault`, `onecli run` or `onecli sessions create`. **Select all** and `--services all` never include it. A session that already runs can be given it on its page, or with `onecli sessions services add <session> bitwarden`
- [Bitwarden Agent Access CLI](https://github.com/bitwarden/agent-access/releases) (`aac`) installed
- A Bitwarden account with credentials stored as login items (the password field is used for injection)

## Setup

### 1. Start the `aac` listener

```bash
aac listen --psk
```

This generates a pairing code (two 64-character hex strings joined by `_`). Keep this terminal open.

### 2. Pair it with a vault

Open the vault's **Services** page in the dashboard, open its **...** menu and choose **External sources**. Click **Connect** on **Bitwarden**, paste the pairing code and click **Connect Bitwarden**.

The gateway establishes an encrypted Noise protocol session with your Bitwarden app through a WebSocket relay.

### 3. Test it

Where the agent runs, in a session that lists Bitwarden, load its settings and make a request:

```bash
# onecli connect writes agent.env and prints where
. ~/.config/onecli/agent.env
curl https://httpbin.org/headers
```

If your Bitwarden vault has a login item with `httpbin.org` as the URI, the password will be injected as `Authorization: Bearer <password>`. If nothing is injected, check that the session lists Bitwarden: `onecli sessions get <session>` shows it under **Password managers**.

## Credential Matching

The gateway asks Bitwarden for credentials by domain. Bitwarden matches against the URI field of the login items in your Bitwarden vault. The injection rule depends on the host:

| Host                | Header          | Format           |
| ------------------- | --------------- | ---------------- |
| `api.anthropic.com` | `x-api-key`     | Raw value        |
| Everything else     | `Authorization` | `Bearer <value>` |

To use this with Anthropic, store your API key as the password in a Bitwarden login item with URI `api.anthropic.com`.

## Environment Variables

| Variable              | Default                     | Description                                              |
| --------------------- | --------------------------- | -------------------------------------------------------- |
| `BITWARDEN_PROXY_URL` | `wss://ap.lesspassword.dev` | WebSocket relay for the Bitwarden Remote Access protocol |

## Session Behavior

- Sessions are restored from the database on first credential request after a gateway restart, not at startup.
- Sessions unused for 30 minutes are evicted from memory. The next request restores them from the database automatically.
- If a session can't be restored (e.g. the Bitwarden app was reinstalled), disconnect it in the vault's **External sources** panel and pair again with a new code.

## 1Password

1Password connects with a [Service Account](https://developer.1password.com/docs/service-accounts/) token instead of app pairing, and it is not a hostname-matched fallback: it supplies values for keys you explicitly point at it. A key with an `op://vault/item/field` reference is resolved through the 1Password SDK at request time, so the value never sits in the OneCLI database.

Setup: on the vault's **Services** page, open the **...** menu, choose **External sources**, click **Connect** on **1Password** and paste a Service Account token. Keys that reference 1Password items are created through the API: `POST /v1/secrets` with `valueSource: "onepassword"` and an `opRef`, for the vault named in `X-Workspace-Id`. The gateway lists the token's vaults, items and fields at `GET /v1/vault/onepassword/{vaults,items,fields}`.

## Architecture

The integration is provider-agnostic: each provider implements the `ExternalSourceProvider` trait, and pairing/status/disconnect are served on provider-generic routes.

```
Browser ──► Gateway /v1/vault/:provider/pair   (pairing / connecting)
Agent   ──► Gateway CONNECT host:443            (credential injection)
              │
              ├─ Service matched? ──► inject it (op:// values resolve via 1Password)
              └─ No match + the session lists Bitwarden? ──► ask Bitwarden ──► inject
```

Key files:

| File                                                         | Role                                                                  |
| ------------------------------------------------------------ | --------------------------------------------------------------------- |
| `apps/gateway/crates/external-source/src/lib.rs`             | `ExternalSourceProvider` trait + `ExternalSourceService` orchestrator |
| `apps/gateway/crates/external-source/src/bitwarden.rs`       | Bitwarden provider (sessions, pairing, caching)                       |
| `apps/gateway/crates/external-source/src/bitwarden_db.rs`    | DB-backed identity + session storage                                  |
| `apps/gateway/crates/external-source/src/onepassword.rs`     | 1Password provider (Service Account session, `op://` cache)           |
| `apps/gateway/crates/external-source/src/onepassword_api.rs` | Bridge to the Node 1Password SDK service                              |
| `apps/gateway/crates/server/src/external_source_api.rs`      | REST endpoints for pair/status/disconnect + the 1P picker             |
