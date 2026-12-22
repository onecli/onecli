# Secret managers

A vault can connect a **secret manager** (1Password, Bitwarden or Keeper Security). A key of that vault can then read its value from one item there, by a **reference**, instead of holding a pasted value. The gateway reads the value when a request needs it and sends it only where the key's host and injection rule say. OneCLI never stores it and the API never shows it. The API calls a connected secret manager a **source** (`/v2/sources`).

Three providers are supported:

| Provider                                          | Connects with                                                                                                                                                 | Reference                                                                                                                                                                            | Finding an item                        |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------- |
| [1Password](https://1password.com)                | a [Service Account](https://developer.1password.com/docs/service-accounts/) token                                                                             | `op://vault/item/field` or `op://vault/item/section/field`, by name or id                                                                                                            | browse vaults, items and fields        |
| [Bitwarden](https://bitwarden.com)                | a pairing code from the [Agent Access](https://github.com/bitwarden/agent-access) listener (`aac listen --psk`)                                               | `bw://<item id>/password` or `bw://<item id>/username`                                                                                                                               | search by website, or paste an item id |
| [Keeper Security](https://www.keepersecurity.com) | a [Secrets Manager](https://docs.keeper.io/keeperpam/secrets-manager/overview) application: its one-time access token, or its configuration as base64 or JSON | `keeper://<record uid>/field/<field>` or `keeper://<record uid>/custom_field/<label>` ([Keeper notation](https://docs.keeper.io/en/keeperpam/secrets-manager/about/keeper-notation)) | browse records and fields              |

## The model

1. **Connect a secret manager to a vault.** Only people who manage the vault can connect, reconnect or disconnect one. They can then point keys at anything its account can read, so give that account only what the vault's agents need.
2. **Point a key at an item.** When a key is added or its value is replaced, it takes either a pasted value or a reference, never both. Only people who manage the vault can point a key at an item, and only in a secret manager connected to that vault.
3. **The gateway reads the value per request.** A session that lists the key gets the value on the key's host, as the key's injection rule says. A session never lists a secret manager itself, only keys.

What a key reads from a secret manager:

- **Bound to its destination.** The value goes only to the key's host and path, like a pasted value.
- **Header safe.** A value must be printable ASCII (bytes `0x21` to `0x7E`), 1 to 8192 bytes. Anything else is never sent. A key whose injection puts the value in the URL path also needs a value that is safe in a path.
- **Cached for a short while.** A value found is kept in memory for `SOURCE_VALUE_CACHE_SECS` (300 seconds by default). A reference that finds nothing is remembered for 30 seconds. After the provider fails (unreachable, rate limited, refused), the secret manager rests for 60 seconds. A host's answer that went out without a key, because its secret manager gave no value, is kept for 5 seconds instead of the usual 60, so the key comes back soon after the secret manager does (a re-pair included).
- **Read again when refused.** When the destination answers 401 or 403 to a request that carried a source value, the gateway drops the cached value, at most once per 30 seconds per reference, so a rotated value is picked up on the next request.
- **Fail closed.** When the secret manager is disconnected or unreachable, or the reference finds nothing, the key sends nothing and the agent is told its credential could not be read. A value whose read was still waiting when the secret manager was disconnected or connected again (a Bitwarden approval, say) is not sent either.

A key that reads from a secret manager stays in its vault: moving it to another vault is refused. Organization-level keys take pasted values only.

## Using it

**Dashboard.** Open the vault's **Secret managers** page and press **Connect**. The page shows whether each one works now and links to the keys that use it. Then, in the value field of an API key or an LLM key (when adding one, or with **Replace value**), the secret manager's logo opens its picker. **Check** asks whether the reference reads a usable value, without showing it.

**CLI.** `onecli vaults sources connect`, `list` and `disconnect` manage secret managers. Keys take `--from 1password --ref <op://...>`, or `--from bitwarden --item <id> [--field password|username]` or `--find <website>`.

**API** (`/v2`):

| Call                                      | What it does                                                                  |
| ----------------------------------------- | ----------------------------------------------------------------------------- |
| `GET /v2/vaults/{id}/sources`             | The vault's sources, with what each can do and how many keys use it           |
| `POST /v2/vaults/{id}/sources`            | Connect (`201`) or replace (`200`) the vault's source of one provider         |
| `GET /v2/sources/{id}`                    | One source, and whether the gateway reaches it now                            |
| `DELETE /v2/sources/{id}`                 | Disconnect it. Keys that point at it send nothing until it is connected again |
| `GET /v2/sources/{id}/entries`            | Browse (`parent`) or search (`search`) names and references, never values     |
| `POST /v2/sources/{id}/checks`            | Whether a reference reads a usable value                                      |
| `POST /v2/vaults/{id}/services`           | `api_key` and `llm_key` take `value` or `source: { provider, ref, label? }`   |
| `PUT /v2/services/{id}/value`             | Replace a key's value with `{ value }` or `{ source }`                        |
| `GET /v2/vaults/{id}/services?source=...` | The keys that read from one provider                                          |

Errors carry an `issue` in `details[0]`: `connection_rejected` (422, the provider refused the token or pairing code), `not_found`, `not_header_safe`, `invalid_ref` and `not_supported` (422), `not_connected` and `source_not_connected` (409), `source_key_not_movable` (422), `value_or_source` (422, a key write with both or neither of `value` and `source`), and `source_not_listable` (422, a session write that still names a source), plus `503` when the source cannot be reached and `429` when it limits requests.

## Bitwarden

Bitwarden is reached through the Agent Access protocol: the gateway pairs with an `aac` listener that a person runs, over an encrypted Noise channel through a relay.

1. Run `aac listen --psk` and keep it running. It prints a pairing code.
2. Connect Bitwarden to the vault with that code. A wrong, used or expired code is refused after about 10 seconds, and a refused code leaves a working connection as it was.
3. Point keys at items by item id. The listener may ask the person to approve each request.

Find by website asks the listener for one login whose name, username or URI contains the website's host (a pasted URL is cut to its host). The listener answers only when exactly one login matches: a site with two logins finds nothing, so name the item by its id. A request the person denies, and a listener whose vault is locked, also read as not found.

When the listener stops, keys that read from Bitwarden send nothing until it runs again. The relay cannot tell the gateway whether a listener is up, and the gateway never asks a question just to find out (the listener could prompt the person). So the Secret managers page says **Listener offline** once a real request went unanswered, on every gateway (the mark lives in the cache store), and Connected again after the next answer, a new pairing or 15 minutes. A session the gateway holds is dropped after 30 minutes unused and restored from the stored pairing on the next request. If the listener's identity changes (a reinstall), disconnect and pair again.

| Variable              | Default                     | Description                                |
| --------------------- | --------------------------- | ------------------------------------------ |
| `BITWARDEN_PROXY_URL` | `wss://ap.lesspassword.dev` | The relay the gateway reaches listeners by |

## 1Password

1Password is reached through a Service Account token, through the API's 1Password SDK service. The token is sealed at rest. Grant the service account read access to the vaults the keys need, and nothing more.

## Keeper Security

Keeper Security is reached through a [Secrets Manager](https://docs.keeper.io/keeperpam/secrets-manager/overview) application, through the API's Keeper Secrets Manager SDK service. Share with the application only the records the keys need. Connect it with one of three methods, picked in the connect form (or `method` in the connect body): `one_time_token`, `base64` or `json`.

A one-time access token works once: the gateway binds it to the application's configuration, stores only that (sealed at rest), and the token is spent. A pasted configuration is checked with Keeper before it is stored. When Keeper refuses the application later (its access expired, it was revoked or its client was removed), the source reads **Rejected** until it is connected again. The picker lists the records shared with the application, then a record's fields. A reference names a record by its uid, so renaming the record in Keeper does not break the key. See the [Keeper guide](https://docs.keeper.io/keeperpam/secrets-manager/integrations/onecli-external-source).

## Architecture

```
Dashboard / CLI / SDK ──► API /v2/sources/*        (manage check, audit)
                            │
                            ▼
                         Gateway /internal/sources/{connect,disconnect,status,entries,check}
                            (shared internal secret, vault fenced to its organization)

Agent ──► Gateway CONNECT host:443
            └─ a listed key whose value_source is a provider
                 ──► that vault's source ──► header-safe value ──► inject on the key's host
```

| Where                                                             | Role                                                                    |
| ----------------------------------------------------------------- | ----------------------------------------------------------------------- |
| `apps/gateway/crates/external-source/src/lib.rs`                  | `SourceProvider` trait, `SourceError`, `ExternalSourceService` routing  |
| `apps/gateway/crates/external-source/src/source_ref.rs`           | `SourceRef`, the parsed reference                                       |
| `apps/gateway/crates/external-source/src/source_ref_vectors.json` | Valid and invalid references, read by the gateway's and the API's tests |
| `apps/gateway/crates/external-source/src/session.rs`              | One session per vault, checked against its row, idle eviction           |
| `apps/gateway/crates/external-source/src/value_cache.rs`          | The value cache, negative cache and error rest                          |
| `apps/gateway/crates/external-source/src/onepassword.rs`          | The 1Password provider                                                  |
| `apps/gateway/crates/external-source/src/bitwarden.rs`            | The Bitwarden provider                                                  |
| `apps/gateway/crates/external-source/src/keepersecurity.rs`       | The Keeper Security provider                                            |
| `packages/api/src/services/keepersecurity-service.ts`             | The Keeper Secrets Manager SDK service the gateway calls                |
| `apps/gateway/crates/server/src/internal_sources.rs`              | The internal door the API calls                                         |
| `apps/gateway/crates/proxy/src/source_refresh.rs`                 | Dropping a refused value                                                |
| `packages/api/src/validations/source-ref.ts`                      | The reference grammar, as the API checks it                             |
| `packages/api/src/services/source-providers.ts`                   | The providers as the API names them, and what each can do               |
| `packages/api/src/lib/openapi/sources.ts`                         | The `/v2` source routes and their connect bodies                        |
| `apps/web/src/lib/screens/sources/`                               | The Secret managers page, connect forms, pickers and the source button  |

## Adding a provider

A provider is one module per layer and one row in each registry. Nothing else changes: the session map, the cache, the door, the routes, the key forms and the injection path are shared.

1. **Gateway module** in `apps/gateway/crates/external-source/src/`: a `pub const PROVIDER` id and a type that implements `SourceProvider` (`parse_ref`, `connect`, `status`, `disconnect`, `resolve`, `forget_value`, and `entries` when it can browse or search). What it can do (browse, search) is the API's to say, in step 5, not the gateway's. Keep one session per vault with `session.rs` and its values in `value_cache.rs`. Map every provider failure to a `SourceError`, never to the provider's own text.
2. **Seal what it stores**: a new cell in `apps/gateway/crates/crypto/src/owners.rs` for its connection data.
3. **Register it** where the running gateway builds `ExternalSourceService` (`apps/gateway/crates/onecli-gateway/src/lib.rs`). The test engine in `apps/gateway/crates/context/src/lib.rs` builds its own list, so add it there too when tests should reach it.
4. **References**: its grammar in `source_ref.rs` and `packages/api/src/validations/source-ref.ts`, with valid and invalid vectors in `source_ref_vectors.json`. Both test suites read the file.
5. **API row** in `packages/api/src/services/source-providers.ts` (name and capabilities; `source-providers.test.ts` holds it to the gateway's ids) and its connect body in `packages/api/src/lib/openapi/sources.ts`. Run `pnpm --filter @onecli/api openapi:write`.
6. **Dashboard row** in `apps/web/src/lib/screens/sources/source-providers.ts` and `source-provider-ui.ts`: its words and logo, a connect form, and a picker.

Rules every provider keeps:

- **Its egress is guarded.** It talks only to the provider's own endpoint, follows no redirect and caps the size of an answer.
- **Values are strings and header safe.** A non-string field, an empty value or one outside printable ASCII is `NotHeaderSafe`, never sent.
- **Errors are fixed words.** Nothing a provider answers reaches a log line, an API answer or the dashboard verbatim, since it may repeat what was sent.
- **Revocation is the row.** Disconnecting deletes the vault's row first, and every gateway instance drops its session when the row no longer matches.

A worked example, HashiCorp Vault KV v2: references like `vault://<mount>/<path>#<field>` (an optional `?version=` pin), connected with AppRole, a token or JWT, with an optional namespace header. `resolve` reads `GET /v1/<mount>/data/<path>` and takes one string field. `entries` lists with `LIST /v1/<mount>/metadata/<path>`, so it browses. A 403 logs in again once. Its address is checked against private ranges unless the self-hoster allows them.
