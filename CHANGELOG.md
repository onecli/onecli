# Changelog

## [3.6.1](https://github.com/onecli/onecli/compare/v3.6.0...v3.6.1) (2026-12-31)


### Bug Fixes

* **api:** isolate pinned undici fetch from concurrent requests ([#695](https://github.com/onecli/onecli/issues/695)) ([a34883f](https://github.com/onecli/onecli/commit/a34883f634ec74f379867951c52550ac34e18b16))
* **gateway:** count bytes moving under TLS as activity ([#724](https://github.com/onecli/onecli/issues/724)) ([6f8665c](https://github.com/onecli/onecli/commit/6f8665c0419393ab8472d20e9d766a9a8f5baa84))
* **gateway:** flush relayed writes and close a pipe stuck on one ([#669](https://github.com/onecli/onecli/issues/669)) ([4f7bfca](https://github.com/onecli/onecli/commit/4f7bfca19d7191b027ba1f13254b031e5fccc708))
* **gateway:** inject the Linear token for uploads.linear.app ([#701](https://github.com/onecli/onecli/issues/701)) ([e3e9d8b](https://github.com/onecli/onecli/commit/e3e9d8bd98d6f7d7b66d34f19625daad6936aa8d))
* **install:** pull images before stopping a running stack ([#694](https://github.com/onecli/onecli/issues/694)) ([4672e52](https://github.com/onecli/onecli/commit/4672e529b50f29dea1b722e2d791fb1de1e6b4b7))
* keep the last line when appending to a file with no trailing newline ([#704](https://github.com/onecli/onecli/issues/704)) ([42f88d1](https://github.com/onecli/onecli/commit/42f88d111b552e35d31b92d0fe8ca89c06e9e298))

## [3.6.0](https://github.com/onecli/onecli/compare/v3.5.1...v3.6.0) (2026-12-31)


### Features

* chat apps over MCP, approvals that do not hang, live requests ([#710](https://github.com/onecli/onecli/issues/710)) ([dfe3aa8](https://github.com/onecli/onecli/commit/dfe3aa844b6a9381786280e206a6e096806a4c2d))
* connect several accounts of an app, Bitwarden access tokens, clearer approvals ([#722](https://github.com/onecli/onecli/issues/722)) ([6c16056](https://github.com/onecli/onecli/commit/6c16056fa2e485b17b29c1709c16cfb6ae1b64b7))

## [3.5.1](https://github.com/onecli/onecli/compare/v3.5.0...v3.5.1) (2026-12-22)


### Bug Fixes

* **api:** stamp the real ChatGPT account id into the Codex auth stub ([#578](https://github.com/onecli/onecli/issues/578)) ([b0c32db](https://github.com/onecli/onecli/commit/b0c32dbf2274a8e1d9f4a9bd4a27dac09e822824))

## [3.5.0](https://github.com/onecli/onecli/compare/v3.4.0...v3.5.0) (2026-12-21)


### Features

* agent sign-up, secret manager keys, Claude key failover, and git and gh through the gateway ([#700](https://github.com/onecli/onecli/issues/700)) ([9b2d67e](https://github.com/onecli/onecli/commit/9b2d67e87265d26067d4a070ca0f18d7b78be122))


### Bug Fixes

* canonicalize configured origins in the API and the gateway ([#561](https://github.com/onecli/onecli/issues/561)) ([553f235](https://github.com/onecli/onecli/commit/553f235a1a645b67d21cd585be37fae360ef0040))
* **gateway:** forward an unknown host's web page instead of the no_service nudge ([#545](https://github.com/onecli/onecli/issues/545)) ([45c3d31](https://github.com/onecli/onecli/commit/45c3d3149d82ae8551f3440326107b3517a8b55f))

## [3.4.0](https://github.com/onecli/onecli/compare/v3.3.1...v3.4.0) (2026-12-13)


### Features

* drop the recent sign-in check, refuse BETTER_AUTH_SECRETS, upgrade old databases through 3.1.0 ([#685](https://github.com/onecli/onecli/issues/685)) ([2fc68d4](https://github.com/onecli/onecli/commit/2fc68d4e251a4d42d79e22a8d56b872755edfa58))


### Bug Fixes

* refresh GitHub user tokens that expire ([#683](https://github.com/onecli/onecli/issues/683)) ([08fbf4f](https://github.com/onecli/onecli/commit/08fbf4fb8982903ad84603f0b65b079762ac3923))
* scope gateway cors to the dashboard origin ([#473](https://github.com/onecli/onecli/issues/473)) ([5b82afe](https://github.com/onecli/onecli/commit/5b82afe4e4d5331b291cecbd68b8846a50a669f5))
* sign in with AUTH_SECRET alone, and upgrade 1.x databases from before the migration history ([#688](https://github.com/onecli/onecli/issues/688)) ([cec026e](https://github.com/onecli/onecli/commit/cec026ec9070a935eb6eb25fd79659b765003e51))
* upgrade better-auth to 1.7.30, clearing its four advisories ([#681](https://github.com/onecli/onecli/issues/681)) ([f430bd5](https://github.com/onecli/onecli/commit/f430bd509601d822978d4dc92c6d9f9db0c5a136))

## [3.3.1](https://github.com/onecli/onecli/compare/v3.3.0...v3.3.1) (2026-12-12)


### Bug Fixes

* revoke unclaimed sign-ins, scope machine cursors, finish the devices rollout, update dependencies ([#678](https://github.com/onecli/onecli/issues/678)) ([7ee0b0e](https://github.com/onecli/onecli/commit/7ee0b0e5807a082b086e87d3bfae7030376817a8))

## [3.3.0](https://github.com/onecli/onecli/compare/v3.2.0...v3.3.0) (2026-12-11)


### Features

* devices and machines, the vault Access page, and access requests removed ([#675](https://github.com/onecli/onecli/issues/675)) ([9aabc7b](https://github.com/onecli/onecli/commit/9aabc7b2b59f63bfbca536ae47e952fd7c19deca))

## [3.2.0](https://github.com/onecli/onecli/compare/v3.1.0...v3.2.0) (2026-12-10)


### Features

* agent sessions and services replace agents and items, identities and post-quantum TLS ([#670](https://github.com/onecli/onecli/issues/670)) ([e459039](https://github.com/onecli/onecli/commit/e459039cccc6ea0615a7778ef51fe8b0d5b1f0ac))

## [3.1.0](https://github.com/onecli/onecli/compare/v3.0.0...v3.1.0) (2026-12-04)


### Features

* vault images, auth.md for agents, and request details in Activity ([#663](https://github.com/onecli/onecli/issues/663)) ([f58bfdb](https://github.com/onecli/onecli/commit/f58bfdb0406e877903ff3b46fac963f9ccd05fe8))

## [3.0.0](https://github.com/onecli/onecli/compare/v2.20.0...v3.0.0) (2026-12-02)


### ⚠ BREAKING CHANGES

* The hosted agent routes are gone from /v1: /agents runs, crons, channels, webhooks, memory, usage, evals, approval outcomes, library skills and sandbox ports, and /runs, /turns, /conversations, /usage, /skills, /runner, /runners, /channels, /channel-adapter, /hooks, /ssh-terminator, /preview-auth, /preview-relay, /org/channels, /org/skills and /org/skill-library.
* Invitations are no longer part of this edition: /v1/invitations and /v1/org/invitations are not served.
* An agent's credential (oc_agent_) on a route that is for a person now gets 403 with code person_required ("This call is for a person, not an agent."), where it used to get 401. Scripts that read 401 as "sign in again" should treat person_required as "use a person's key".
* The self-hosted agent runner is gone: the runner, ssh-terminator and channel-adapter services leave docker-compose.yml, and the chart drops runner, sandboxes, channelAdapter and slackSharedApp with their RUNNER_*, TERMINATOR_*, CHANNEL_ADAPTER_* and SLACK_SHARED_* settings.
* ENTERPRISE_ENABLED is no longer read: it leaves docker-compose.yml and the chart's enterpriseEnabled value, and everything in this repo is Apache-2.0.
* API keys made before 3.0 (oc_ and oc_org_) stop working when the 3.0 migrations run: the table that held them is dropped. Make a new key at Settings > API keys and move the CLI, the SDK and your scripts to it (with a new key, the /v1 calls that act in a workspace need the X-Workspace-Id header).
* Agent tokens made before 3.0 (aoc_) stop working: the gateway no longer takes them and the 3.0 migrations drop the column that held them. Connect each agent to its vault again (Connect agent in the dashboard, POST /v2/agents or a connect token) so it gets its own credential (oc_agent_), then remove the agents from before 3.0, which stay listed.
* GET and POST /v1/agents and GET /v1/container-config answer 410 with the way forward: an agent connects with POST /v2/agents, GET /v2/agents lists the agents and an agent reads its gateway settings from GET /v2/agents/me. CLI and SDK releases that still call them fail with that message: update them.

### Features

* OneCLI 3.0, the agent vault ([#661](https://github.com/onecli/onecli/issues/661)) ([ba695ba](https://github.com/onecli/onecli/commit/ba695baefc249cc5c80e354293faa99726bf7ce3))

## [2.20.0](https://github.com/onecli/onecli/compare/v2.19.0...v2.20.0) (2026-11-09)


### Features

* Settings modal, DM threads, Slack reactions, smooth chat streaming, browser dialogs ([#644](https://github.com/onecli/onecli/issues/644)) ([9d5c600](https://github.com/onecli/onecli/commit/9d5c6008f8c89de22d8dce7c0802c5952b9306e3))

## [2.19.0](https://github.com/onecli/onecli/compare/v2.18.0...v2.19.0) (2026-11-05)


### Features

* context sizing, Approve similar, honest refusals, read-only home restarts, faster wakes ([#640](https://github.com/onecli/onecli/issues/640)) ([1d63469](https://github.com/onecli/onecli/commit/1d6346933ba0615fc5a313afcbb1c2a30f54dd0a))

## [2.18.0](https://github.com/onecli/onecli/compare/v2.17.0...v2.18.0) (2026-11-03)


### Features

* Bitbucket Cloud, schedule checks, agents send files and post into threads, Codex logins ([#635](https://github.com/onecli/onecli/issues/635)) ([e98119c](https://github.com/onecli/onecli/commit/e98119cdd54b01d6a391e1664bd8a4d1b316d755))

## [2.17.0](https://github.com/onecli/onecli/compare/v2.16.0...v2.17.0) (2026-10-31)


### Features

* PostgreSQL through the gateway, Zendesk and HeyReach, readable approval cards, Slack as you ([#631](https://github.com/onecli/onecli/issues/631)) ([4692e04](https://github.com/onecli/onecli/commit/4692e04a2068021d28c9073d68100b0bc96bfab8))

## [2.16.0](https://github.com/onecli/onecli/compare/v2.15.0...v2.16.0) (2026-10-22)


### Features

* agents manage their webhooks, failed channel replies alert the owner, image previews in chat ([#622](https://github.com/onecli/onecli/issues/622)) ([903f2cf](https://github.com/onecli/onecli/commit/903f2cfad35000d92a470f8aa8b52d468f750b3e))

## [2.15.0](https://github.com/onecli/onecli/compare/v2.14.0...v2.15.0) (2026-10-21)


### Features

* GitHub skill library, browser steps, private preview links, custom connections, multi-replica runner ([#620](https://github.com/onecli/onecli/issues/620)) ([bb78529](https://github.com/onecli/onecli/commit/bb78529a2cacbe96b22c64fc0c01a4b7de8a1b92))

## [2.14.0](https://github.com/onecli/onecli/compare/v2.13.0...v2.14.0) (2026-10-14)


### Features

* missing OAuth permission warnings, Drive "Shared with me", Slack on Kubernetes ([#615](https://github.com/onecli/onecli/issues/615)) ([6a31200](https://github.com/onecli/onecli/commit/6a31200839dcf107303c829892333fd54a0ff8df))

## [2.13.0](https://github.com/onecli/onecli/compare/v2.12.0...v2.13.0) (2026-10-14)


### Features

* Send now, live replies, workspace timezone, desktop browser, shared connections ([#613](https://github.com/onecli/onecli/issues/613)) ([6297366](https://github.com/onecli/onecli/commit/6297366dbe4b35f7176526a7399e30dd82eead43))

## [2.12.0](https://github.com/onecli/onecli/compare/v2.11.2...v2.12.0) (2026-10-08)


### Features

* open tunnel lane for browsers, Runs and Network tabs in Activity ([#611](https://github.com/onecli/onecli/issues/611)) ([2174a54](https://github.com/onecli/onecli/commit/2174a54d1d48b26c0459bd612625584092a1c5c2))

## [2.11.2](https://github.com/onecli/onecli/compare/v2.11.1...v2.11.2) (2026-10-08)


### Bug Fixes

* **publish:** log the chart job in through docker/login-action so cosign can sign ([#609](https://github.com/onecli/onecli/issues/609)) ([998e1fa](https://github.com/onecli/onecli/commit/998e1fa06c779ec0673680589d967c9d709990f0))

## [2.11.1](https://github.com/onecli/onecli/compare/v2.11.0...v2.11.1) (2026-10-08)


### Bug Fixes

* **publish:** pin cosign-installer to an exact v4 tag so the chart job can start ([#607](https://github.com/onecli/onecli/issues/607)) ([d7c7c5f](https://github.com/onecli/onecli/commit/d7c7c5f8b25b971097d53763077de9e4705341bb))

## [2.11.0](https://github.com/onecli/onecli/compare/v2.10.0...v2.11.0) (2026-10-08)


### Features

* Helm chart for Kubernetes self-hosting, agent webhooks, evals and run history ([#605](https://github.com/onecli/onecli/issues/605)) ([9a730fb](https://github.com/onecli/onecli/commit/9a730fb592671b49654be18c62204dfa8d298a4d))

## [2.10.0](https://github.com/onecli/onecli/compare/v2.9.0...v2.10.0) (2026-10-07)


### Features

* Pylon integration, setup-guide links on every connect surface, and a two-image agent sandbox ([#603](https://github.com/onecli/onecli/issues/603)) ([c378134](https://github.com/onecli/onecli/commit/c378134e06213644845c98f28009deb370fb9ab1))

## [2.9.0](https://github.com/onecli/onecli/compare/v2.8.0...v2.9.0) (2026-10-06)


### Features

* Circleback integration, Navan paste cleaning and agent API-docs hints ([#601](https://github.com/onecli/onecli/issues/601)) ([37e0e21](https://github.com/onecli/onecli/commit/37e0e21d41cb0b22cc3dc32e4c3ca2736ee72e73))

## [2.8.0](https://github.com/onecli/onecli/compare/v2.7.0...v2.8.0) (2026-10-06)


### Features

* Google Drive folder permissions, Navan + Timeless apps, grouped Slack approvals, OAuth refresh hardening, egress guard ([#599](https://github.com/onecli/onecli/issues/599)) ([93a639b](https://github.com/onecli/onecli/commit/93a639b9ab1c626a86786413a24339e738d8933c))

## [2.7.0](https://github.com/onecli/onecli/compare/v2.6.0...v2.7.0) (2026-10-03)


### Features

* Salesforce and new apps, readable approval cards, send_file, agent-to-agent messaging ([#596](https://github.com/onecli/onecli/issues/596)) ([33ad3d3](https://github.com/onecli/onecli/commit/33ad3d3e8f561658cc84b310a10824207d69fe32))


### Bug Fixes

* invite dead ends, apps in agent channels, and a browser-ready agent image ([#554](https://github.com/onecli/onecli/issues/554)) ([3e595ef](https://github.com/onecli/onecli/commit/3e595ef04d1af420aab35bbe014967d1024e3d86))
* **web:** preserve API status for malformed error bodies ([#559](https://github.com/onecli/onecli/issues/559)) ([8ea47cd](https://github.com/onecli/onecli/commit/8ea47cd88973742e482791600f71199834b54b22))

## [2.6.0](https://github.com/onecli/onecli/compare/v2.5.0...v2.6.0) (2026-09-07)


### Features

* outbound channel capabilities on an approval loop ([#550](https://github.com/onecli/onecli/issues/550)) ([2a891f1](https://github.com/onecli/onecli/commit/2a891f1b79882b18064f3b228ad8a037df52addc))

## [2.5.0](https://github.com/onecli/onecli/compare/v2.4.0...v2.5.0) (2026-09-03)


### Features

* Slack reach grants, Stripe integration, and live turn narration ([#547](https://github.com/onecli/onecli/issues/547)) ([d34bad9](https://github.com/onecli/onecli/commit/d34bad9ba78c74db8fcfbfcc11eb3613ea571301))


### Bug Fixes

* AWS Marketplace billing, person reach grants, and the Slack progress card ([#548](https://github.com/onecli/onecli/issues/548)) ([a747a8e](https://github.com/onecli/onecli/commit/a747a8eafe792f6b264003de8ce884dd368ca702))
* **gateway:** bound upstream response-header wait and rotate suspect client pools ([#541](https://github.com/onecli/onecli/issues/541)) ([630a8ce](https://github.com/onecli/onecli/commit/630a8cec514c64232c29d0c53b05667d52841728))
* **security:** restrict credentialed CORS to trusted origins ([#520](https://github.com/onecli/onecli/issues/520)) ([51eb53f](https://github.com/onecli/onecli/commit/51eb53ff97046f17dd66de2255106c2b01242f04))

## [2.4.0](https://github.com/onecli/onecli/compare/v2.3.1...v2.4.0) (2026-09-01)


### Features

* live Slack task cards, web live activity loader, answer extraction fix ([#540](https://github.com/onecli/onecli/issues/540)) ([59df414](https://github.com/onecli/onecli/commit/59df414bfba5cea674f6396a01aae4d287b439f7))


### Bug Fixes

* fail-closed policy hardening, cargo-workspace gateway, agent-flavored Slack apps ([#538](https://github.com/onecli/onecli/issues/538)) ([f5ee386](https://github.com/onecli/onecli/commit/f5ee38657c2d6cff07bc19e84f9abf40b3b5af1f))

## [2.3.1](https://github.com/onecli/onecli/compare/v2.3.0...v2.3.1) (2026-08-29)


### Bug Fixes

* **gateway:** limit openai host expansion to oauth secrets only ([#525](https://github.com/onecli/onecli/issues/525)) ([4d9a4e1](https://github.com/onecli/onecli/commit/4d9a4e1e01ba98a02c080b76e4a2e1197f23cd87))
* nonce-based CSP, enterprise-default E2E suites, chat-first onboarding ([#531](https://github.com/onecli/onecli/issues/531)) ([e1b1555](https://github.com/onecli/onecli/commit/e1b1555dedef469ec089104a56ad3cde3db1236f))

## [2.3.0](https://github.com/onecli/onecli/compare/v2.2.3...v2.3.0) (2026-08-28)


### Features

* shared Slack app - team onboarding from Slack ([#523](https://github.com/onecli/onecli/issues/523)) ([8d4381c](https://github.com/onecli/onecli/commit/8d4381c2a40e0b662976313644caccc678dc83e0))
* Snowflake integration, platform Anthropic trial credit, Slack CDN redirect fix ([#528](https://github.com/onecli/onecli/issues/528)) ([4b94687](https://github.com/onecli/onecli/commit/4b94687e1727b2d74228d0e111045fe98c479505))

## [2.2.3](https://github.com/onecli/onecli/compare/v2.2.2...v2.2.3) (2026-08-26)


### Bug Fixes

* per-conversation jcode sessions + busy self-heal, agent report-back contract, standalone ssh-terminator app ([#518](https://github.com/onecli/onecli/issues/518)) ([c536924](https://github.com/onecli/onecli/commit/c536924594886d7a93101397cddf74073379bfaa))
* self-host SSH docker backend + default-on provisioning, one-shot schedules, visible swarm/watch wakes ([#522](https://github.com/onecli/onecli/issues/522)) ([1a9f721](https://github.com/onecli/onecli/commit/1a9f72125ffd365eb72eb81620da6c0a7d903f6c))

## [2.2.2](https://github.com/onecli/onecli/compare/v2.2.1...v2.2.2) (2026-08-25)


### Bug Fixes

* heartbeat turn liveness + 6h ceiling, onboarding v2, in-place model-key recovery, plan catalog, self-host version line ([#515](https://github.com/onecli/onecli/issues/515)) ([909da33](https://github.com/onecli/onecli/commit/909da33a7edc71719ff11b6e40aeca6ef0f26537))

## [2.2.1](https://github.com/onecli/onecli/compare/v2.2.0...v2.2.1) (2026-08-24)


### Bug Fixes

* user-chosen Slack transport, removable org workspaces in every state, agent-image upgrades on self-host ([#513](https://github.com/onecli/onecli/issues/513)) ([b2ff642](https://github.com/onecli/onecli/commit/b2ff64240124e09ae23bb5501b637764d4656e39))

## [2.2.0](https://github.com/onecli/onecli/compare/v2.1.0...v2.2.0) (2026-08-24)


### Features

* **turns:** 1h ceiling, pre-ceiling wrap-up warning, honest time-limit copy ([#510](https://github.com/onecli/onecli/issues/510)) ([fd44ea0](https://github.com/onecli/onecli/commit/fd44ea0c54f0521f2a06ea8ef75691ee2c10b8fb))

## [2.1.0](https://github.com/onecli/onecli/compare/v2.0.1...v2.1.0) (2026-08-24)


### Features

* SSH front door, registered keys, durable sandbox homes, hosted-agent fan-out ([#508](https://github.com/onecli/onecli/issues/508)) ([f383b31](https://github.com/onecli/onecli/commit/f383b3185e3a52907da531510d5d659b79e7460a))


### Bug Fixes

* coded model-provider refusals, stale approval cards, and pinned-connection path fallback ([#504](https://github.com/onecli/onecli/issues/504)) ([ff7a192](https://github.com/onecli/onecli/commit/ff7a1921a95943d19066567b274c1d3c9c157c14))

## [2.0.1](https://github.com/onecli/onecli/compare/v2.0.0...v2.0.1) (2026-08-18)


### Bug Fixes

* chat-native approval cards, cross-surface sync, and channel seams ([#501](https://github.com/onecli/onecli/issues/501)) ([3513c69](https://github.com/onecli/onecli/commit/3513c69f0edfd4d35920499a154385c5e61e081b))
* restore GitHub-detectable Apache-2.0 LICENSE ([#499](https://github.com/onecli/onecli/issues/499)) ([17e7db1](https://github.com/onecli/onecli/commit/17e7db175fad1c070829e2f12f78ac1205d522d6))

## [2.0.0](https://github.com/onecli/onecli/compare/v1.45.0...v2.0.0) (2026-08-18)


### Features

* OneCLI v2 - workspaces, split services, hosted agents ([#497](https://github.com/onecli/onecli/issues/497)) ([612ce80](https://github.com/onecli/onecli/commit/612ce802701c2b8532a77c56cbc5e020f42edd90))

## [1.45.0](https://github.com/onecli/onecli/compare/v1.44.0...v1.45.0) (2026-07-31)


### Features

* install page, per-connection resources, approvals bell ([#470](https://github.com/onecli/onecli/issues/470)) ([834af80](https://github.com/onecli/onecli/commit/834af801e35a09ab7b01669a65488de4a89687e9))

## [1.44.0](https://github.com/onecli/onecli/compare/v1.43.3...v1.44.0) (2026-07-29)


### Features

* agent grants — per-agent credential access replaces the project policy page ([#462](https://github.com/onecli/onecli/issues/462)) ([7e1c0e3](https://github.com/onecli/onecli/commit/7e1c0e3bdb9817e7cc7ba2378269242e0040e9a3))

## [1.43.3](https://github.com/onecli/onecli/compare/v1.43.2...v1.43.3) (2026-07-26)


### Bug Fixes

* **gateway:** merge secret and OAuth app injection on shared hosts ([#429](https://github.com/onecli/onecli/issues/429)) ([8a2da30](https://github.com/onecli/onecli/commit/8a2da302680785e34a3b92d1b859af3ff9c591e4))

## [1.43.2](https://github.com/onecli/onecli/compare/v1.43.1...v1.43.2) (2026-07-26)


### Bug Fixes

* **docker:** reap the gateway — tini as PID 1 plus a supervising entrypoint ([#431](https://github.com/onecli/onecli/issues/431)) ([206336e](https://github.com/onecli/onecli/commit/206336e4388d9d96d57df323c070f46772f422be))

## [1.43.1](https://github.com/onecli/onecli/compare/v1.43.0...v1.43.1) (2026-07-25)


### Bug Fixes

* **gateway:** send client_id on OpenAI OAuth token refresh ([#434](https://github.com/onecli/onecli/issues/434)) ([f8179ac](https://github.com/onecli/onecli/commit/f8179ac80e003dacd16a0e4dfee2f0db330211bb))
* resolve public URLs from what we configured, not from request headers ([#451](https://github.com/onecli/onecli/issues/451)) ([a9799ca](https://github.com/onecli/onecli/commit/a9799ca0b4a7fb91ed29f7f7241f29f418090496))

## [1.43.0](https://github.com/onecli/onecli/compare/v1.42.0...v1.43.0) (2026-07-25)


### Features

* drop the legacy policy model, convert to v2 rules on boot ([#448](https://github.com/onecli/onecli/issues/448)) ([345ac58](https://github.com/onecli/onecli/commit/345ac585fdcd7dc4b05b36236022cbb4d4367b91))


### Bug Fixes

* **api:** resolve the OAuth callback's app origin from configured APP_URL ([#421](https://github.com/onecli/onecli/issues/421)) ([8d11172](https://github.com/onecli/onecli/commit/8d111722c0cab2a019c4727d6fd42fdb90946806))

## [1.42.0](https://github.com/onecli/onecli/compare/v1.41.0...v1.42.0) (2026-07-23)


### Features

* unified first-match policy engine with automatic migration ([#436](https://github.com/onecli/onecli/issues/436)) ([21b015b](https://github.com/onecli/onecli/commit/21b015b6621346d8d43ea0b96c571bc2f24e8b10))


### Bug Fixes

* **policy:** close credential-injection host-enforcement bypass ([#438](https://github.com/onecli/onecli/issues/438)) ([1633c21](https://github.com/onecli/onecli/commit/1633c21e20874f7d9add80f2d566c7c5424070d4))

## [1.41.0](https://github.com/onecli/onecli/compare/v1.40.0...v1.41.0) (2026-07-07)


### Features

* API-first connections/rules/vaults + per-connection agent access ([#412](https://github.com/onecli/onecli/issues/412)) ([71f13ee](https://github.com/onecli/onecli/commit/71f13eef11ee10cd280c020f21d34a738985c840))
* edition variants, connect-only web surface, shared-org bootstrap ([#407](https://github.com/onecli/onecli/issues/407)) ([405077c](https://github.com/onecli/onecli/commit/405077c34334fff36f259aa182917d5244e6b60f))
* org app-config provider, identity-conflict hook, org-routes seam, connection provenance ([#415](https://github.com/onecli/onecli/issues/415)) ([3c8dc9e](https://github.com/onecli/onecli/commit/3c8dc9e8e2d6f50caa138590523961fe901c0622))


### Bug Fixes

* **auth:** serve NextAuth at /api/auth so self-hosted OAuth login works ([#362](https://github.com/onecli/onecli/issues/362)) ([#406](https://github.com/onecli/onecli/issues/406)) ([b708697](https://github.com/onecli/onecli/commit/b7086974879548b2e51525dc0d9e68128f40ccc1))

## [1.40.0](https://github.com/onecli/onecli/compare/v1.39.0...v1.40.0) (2026-06-30)


### Features

* add URL path injection for path-embedded credentials ([#356](https://github.com/onecli/onecli/issues/356)) ([fa6d816](https://github.com/onecli/onecli/commit/fa6d816851da0b8b54772aa24a345c452bdde5bc))
* introduce edition→capability layer ([#402](https://github.com/onecli/onecli/issues/402)) ([663da68](https://github.com/onecli/onecli/commit/663da68e3d8000b6acb17a22f7c2a677fafd055e))
* support alternate connection methods and expand the app catalog ([#398](https://github.com/onecli/onecli/issues/398)) ([e816c76](https://github.com/onecli/onecli/commit/e816c76fb4b269f3decf00a00735c1970b8280db))


### Bug Fixes

* **api-key:** provision per-user keys on read; re-check access on use ([#400](https://github.com/onecli/onecli/issues/400)) ([c7d2432](https://github.com/onecli/onecli/commit/c7d243233c9f2a26ce30d0ab70ed341e4ab13039))

## [1.39.0](https://github.com/onecli/onecli/compare/v1.38.0...v1.39.0) (2026-06-28)


### Features

* add "Hide AI" activity filter and tolerate missing API keys ([#397](https://github.com/onecli/onecli/issues/397)) ([cf387ae](https://github.com/onecli/onecli/commit/cf387ae8cac197f4878b6045aced2a58e6b4d1ec))
* **gateway:** agent-framework-aware gateway skill ([#385](https://github.com/onecli/onecli/issues/385)) ([fb1f357](https://github.com/onecli/onecli/commit/fb1f3571b37af8228f7ee6936b2e51295a253fc4))
* **gateway:** pluggable per-app approval summaries ([#392](https://github.com/onecli/onecli/issues/392)) ([dd782e8](https://github.com/onecli/onecli/commit/dd782e8b1d8b20d8c355ba4b556c72f5a6fe4028))
* live approval notifications, gateway summaries, and fixes ([#393](https://github.com/onecli/onecli/issues/393)) ([2bdc293](https://github.com/onecli/onecli/commit/2bdc29308f0cc276202df2e5ed36a82a8bebdcb0))
* **web:** show build version on Overview and Settings ([#389](https://github.com/onecli/onecli/issues/389)) ([8d52c20](https://github.com/onecli/onecli/commit/8d52c20b57e1c54826387572fa87174e1ab0ef53))

## [1.38.0](https://github.com/onecli/onecli/compare/v1.37.0...v1.38.0) (2026-06-18)


### Features

* add Google Contacts (People API) provider ([#355](https://github.com/onecli/onecli/issues/355)) ([fec4f4d](https://github.com/onecli/onecli/commit/fec4f4de1eebfe4a868ff460f6b4da15d6e4bc46))

## [1.37.0](https://github.com/onecli/onecli/compare/v1.36.0...v1.37.0) (2026-06-16)


### Features

* per-agent granular access for app connections ([#366](https://github.com/onecli/onecli/issues/366)) ([622cb26](https://github.com/onecli/onecli/commit/622cb267c61e4769ed7bfd70499ad45bf816ea63))
* platform updates ([#368](https://github.com/onecli/onecli/issues/368)) ([a05782b](https://github.com/onecli/onecli/commit/a05782b83c47b3025593a7c09459d37e0a36dc03))
* **vault:** 1Password as a secret value source ([#113](https://github.com/onecli/onecli/issues/113)) ([ccdfe8d](https://github.com/onecli/onecli/commit/ccdfe8daf09203c169afc2f50d5b7d754c6a8dde))

## [1.36.0](https://github.com/onecli/onecli/compare/v1.35.1...v1.36.0) (2026-06-10)


### Features

* **gateway:** answer Codex onecli-managed token refresh with a synthetic 200 ([#363](https://github.com/onecli/onecli/issues/363)) ([53a2890](https://github.com/onecli/onecli/commit/53a289072dfe7fb4940e79a19d4ff815289be6ba))

## [1.35.1](https://github.com/onecli/onecli/compare/v1.35.0...v1.35.1) (2026-06-04)


### Bug Fixes

* allow digit-leading agent identifiers and flag unknown agents ([#346](https://github.com/onecli/onecli/issues/346)) ([e553d90](https://github.com/onecli/onecli/commit/e553d90ae99ddb0aa276074400cf8fe76c39a3c9))
* restore default project fallback for self-hosted auth ([#348](https://github.com/onecli/onecli/issues/348)) ([6b5cadf](https://github.com/onecli/onecli/commit/6b5cadf0e7607ceaed5e6d5e7220a2a0bd975e13))
* show run command in Get Started dialog ([#350](https://github.com/onecli/onecli/issues/350)) ([8efdf12](https://github.com/onecli/onecli/commit/8efdf12cbe0c1faa9c7407e6927ddfafaf765021))

## [1.35.0](https://github.com/onecli/onecli/compare/v1.34.1...v1.35.0) (2026-06-03)


### Features

* add JFrog Artifactory integration with blocklist system ([#342](https://github.com/onecli/onecli/issues/342)) ([3f1d4ba](https://github.com/onecli/onecli/commit/3f1d4ba7e2a8c5b10ca64b0cf55d432184744f38))

## [1.34.1](https://github.com/onecli/onecli/compare/v1.34.0...v1.34.1) (2026-06-02)


### Bug Fixes

* use non-temp path for CODEX_HOME in container config ([#340](https://github.com/onecli/onecli/issues/340)) ([92b630e](https://github.com/onecli/onecli/commit/92b630e66f7c09fe1d14a1c45c9fa1886402390b))

## [1.34.0](https://github.com/onecli/onecli/compare/v1.33.0...v1.34.0) (2026-06-02)


### Features

* add GitLab integration with OAuth and gateway support ([#286](https://github.com/onecli/onecli/issues/286)) ([ce585fd](https://github.com/onecli/onecli/commit/ce585fd04ebe935a2ad3ce3dbcbb53683ec3d69d))
* add Google Chat / Spaces integration ([#314](https://github.com/onecli/onecli/issues/314)) ([2b36f05](https://github.com/onecli/onecli/commit/2b36f051b431f38cdf979a42ecb0ceeab19a3582))
* unify codex into openai secret type, add app categories and credential stubs ([#339](https://github.com/onecli/onecli/issues/339)) ([26f7c5e](https://github.com/onecli/onecli/commit/26f7c5e9bd6a5e780173d26791bf46950827cdc9))

## [1.33.0](https://github.com/onecli/onecli/compare/v1.32.3...v1.33.0) (2026-05-31)


### Features

* add Codex (OpenAI OAuth) secret type with auto-refresh ([#332](https://github.com/onecli/onecli/issues/332)) ([9e8a0c7](https://github.com/onecli/onecli/commit/9e8a0c7ac367b9080d3f1b108f1bd3eab62ea554))

## [1.32.3](https://github.com/onecli/onecli/compare/v1.32.2...v1.32.3) (2026-05-31)


### Bug Fixes

* migrate export sends data to cloud instead of itself ([#330](https://github.com/onecli/onecli/issues/330)) ([604bc65](https://github.com/onecli/onecli/commit/604bc65a9167bf740457cd43ae035e233ac887a1))

## [1.32.2](https://github.com/onecli/onecli/compare/v1.32.1...v1.32.2) (2026-05-31)


### Bug Fixes

* platform updates ([#328](https://github.com/onecli/onecli/issues/328)) ([c9932a4](https://github.com/onecli/onecli/commit/c9932a4457a9c5bf872b4472e9ad5d40908aaad0))

## [1.32.1](https://github.com/onecli/onecli/compare/v1.32.0...v1.32.1) (2026-05-29)


### Bug Fixes

* return GATEWAY_API_URL from /v1/gateway-url endpoint ([#326](https://github.com/onecli/onecli/issues/326)) ([93df414](https://github.com/onecli/onecli/commit/93df4143d2ba4f5a126ab1a95987600b2b2814e6))

## [1.32.0](https://github.com/onecli/onecli/compare/v1.31.1...v1.32.0) (2026-05-28)


### Features

* platform updates ([#323](https://github.com/onecli/onecli/issues/323)) ([55629b1](https://github.com/onecli/onecli/commit/55629b1cb2de7db16e7ad922c195ad1eb6cb3935))


### Bug Fixes

* derive OAuth redirect URI from request host to resolve localhost vs 127.0.0.1 mismatch ([#325](https://github.com/onecli/onecli/issues/325)) ([ccf5b2b](https://github.com/onecli/onecli/commit/ccf5b2bf4b8f5e19d85ef2f6ade4a942525836de))

## [1.31.1](https://github.com/onecli/onecli/compare/v1.31.0...v1.31.1) (2026-05-26)


### Bug Fixes

* use spreadsheets scope to allow editing existing Google Sheets ([#319](https://github.com/onecli/onecli/issues/319)) ([fa91b50](https://github.com/onecli/onecli/commit/fa91b50d985cb59d05c1fa8019682438f9ada844))

## [1.31.0](https://github.com/onecli/onecli/compare/v1.30.0...v1.31.0) (2026-05-26)


### Features

* org policy mode, scoped gateway URLs, and connect param fix ([#318](https://github.com/onecli/onecli/issues/318)) ([a3f8e51](https://github.com/onecli/onecli/commit/a3f8e5105eae665b9a0140295a02becd96537d92))


### Bug Fixes

* settings nav org-awareness and proxy cookie validation ([#316](https://github.com/onecli/onecli/issues/316)) ([ed1e9a9](https://github.com/onecli/onecli/commit/ed1e9a9ac0bf520b2cecac602ee480f288eef642))

## [1.30.0](https://github.com/onecli/onecli/compare/v1.29.2...v1.30.0) (2026-05-24)


### Features

* inherit parent agent permissions when creating sub-agents ([#312](https://github.com/onecli/onecli/issues/312)) ([a243837](https://github.com/onecli/onecli/commit/a2438377436ff78935d69f8b26a9e13bc24aa6fd)), closes [#297](https://github.com/onecli/onecli/issues/297)

## [1.29.2](https://github.com/onecli/onecli/compare/v1.29.1...v1.29.2) (2026-05-24)


### Bug Fixes

* runtime env vars, credential response, and secret dialog improvements ([#310](https://github.com/onecli/onecli/issues/310)) ([624be33](https://github.com/onecli/onecli/commit/624be33c91ecd6b215a654ba1849dac6e2f13bda))

## [1.29.1](https://github.com/onecli/onecli/compare/v1.29.0...v1.29.1) (2026-05-23)


### Bug Fixes

* show redirect URI in OAuth credentials dialog ([#305](https://github.com/onecli/onecli/issues/305)) ([a7e4cd1](https://github.com/onecli/onecli/commit/a7e4cd1524674b8a258ef58279305cd35f460c73))

## [1.29.0](https://github.com/onecli/onecli/compare/v1.28.1...v1.29.0) (2026-05-23)


### Features

* add Monday.com integration and Sentry cloud-only stub ([#303](https://github.com/onecli/onecli/issues/303)) ([a67f521](https://github.com/onecli/onecli/commit/a67f52157f3fe954a9edbdbcd1599becd4869174))

## [1.28.1](https://github.com/onecli/onecli/compare/v1.28.0...v1.28.1) (2026-05-19)


### Bug Fixes

* show cloud upsell instead of infinite spinner in get-started dialog for OSS ([#293](https://github.com/onecli/onecli/issues/293)) ([6119fc4](https://github.com/onecli/onecli/commit/6119fc411cc40268c204c48d2b412ae14d3a7824))

## [1.28.0](https://github.com/onecli/onecli/compare/v1.27.0...v1.28.0) (2026-05-19)


### Features

* v1 API prefix migration ([#291](https://github.com/onecli/onecli/issues/291)) ([e560f38](https://github.com/onecli/onecli/commit/e560f380a6651910c9f77394fead1d64674e7d11))

## [1.27.0](https://github.com/onecli/onecli/compare/v1.26.0...v1.27.0) (2026-05-18)


### Features

* generic body transform pattern and gateway restructure ([#284](https://github.com/onecli/onecli/issues/284)) ([53c060a](https://github.com/onecli/onecli/commit/53c060a7afd8aaf50c39c899e99f8b8fe83e1b9b))

## [1.26.0](https://github.com/onecli/onecli/compare/v1.25.0...v1.26.0) (2026-05-18)


### Features

* switchable default agent, required identifier, and new app integrations ([#281](https://github.com/onecli/onecli/issues/281)) ([8dc667c](https://github.com/onecli/onecli/commit/8dc667ca4d18c4981c4557af675b8790f06e6495))


### Bug Fixes

* pro dialog ([#283](https://github.com/onecli/onecli/issues/283)) ([3bbee0c](https://github.com/onecli/onecli/commit/3bbee0cd706697660eb34f357b62a6dff066105c))

## [1.25.0](https://github.com/onecli/onecli/compare/v1.24.0...v1.25.0) (2026-05-16)


### Features

* add behavioral conditions to policy rules and org/project permission overlap ([#279](https://github.com/onecli/onecli/issues/279)) ([f3854a0](https://github.com/onecli/onecli/commit/f3854a035ac41fddaa6068c769888a63ea1fd241))

## [1.24.0](https://github.com/onecli/onecli/compare/v1.23.0...v1.24.0) (2026-05-14)


### Features

* add app permission definitions for AWS, Cloudflare, Datadog, and Notion ([#270](https://github.com/onecli/onecli/issues/270)) ([b6bd222](https://github.com/onecli/onecli/commit/b6bd2222fc831d51a55ad264940036cbbba33a84))
* add MongoDB Atlas Administration API integration ([#261](https://github.com/onecli/onecli/issues/261)) ([3cbbc02](https://github.com/onecli/onecli/commit/3cbbc02199e5a92f976d0d36d0aa30c7eeda5586))
* add MongoDB Atlas, GitHub App integrations, org API keys, and OAuth refactoring ([#267](https://github.com/onecli/onecli/issues/267)) ([22b1611](https://github.com/onecli/onecli/commit/22b1611e9527ce105a903f9860562deeb0ad3dd6))

## [1.23.0](https://github.com/onecli/onecli/compare/v1.22.0...v1.23.0) (2026-05-11)


### Features

* add activity page, app permissions, AWS integration, and request telemetry ([#264](https://github.com/onecli/onecli/issues/264)) ([85ffc35](https://github.com/onecli/onecli/commit/85ffc35d1970cadc89f65a67e9fda8d6351b989a))
* add Cloudflare integration with Bearer auth on api.cloudflare.com ([#265](https://github.com/onecli/onecli/issues/265)) ([cbc7be3](https://github.com/onecli/onecli/commit/cbc7be3e59c7d9995bd2af6a49e9740b16fd3df6))


### Bug Fixes

* **gateway:** forward absolute-form https:// proxy requests over TLS ([#259](https://github.com/onecli/onecli/issues/259)) ([353b727](https://github.com/onecli/onecli/commit/353b7273fd26908ec16613f71069c26057f89392))

## [1.22.0](https://github.com/onecli/onecli/compare/v1.21.1...v1.22.0) (2026-05-08)


### Features

* add Notion as OAuth integration ([#257](https://github.com/onecli/onecli/issues/257)) ([c2e80e1](https://github.com/onecli/onecli/commit/c2e80e1002dbb1f9f8e3e1c7a8a6928a5198aabe))

## [1.21.1](https://github.com/onecli/onecli/compare/v1.21.0...v1.21.1) (2026-05-07)


### Bug Fixes

* include hostname in injection cache key ([#251](https://github.com/onecli/onecli/issues/251)) ([#252](https://github.com/onecli/onecli/issues/252)) ([fa6468e](https://github.com/onecli/onecli/commit/fa6468e4711bc283f26b11e68c0ce8dc6a799010))
* serve gateway skill definition from unified API endpoint ([#255](https://github.com/onecli/onecli/issues/255)) ([800ece8](https://github.com/onecli/onecli/commit/800ece89b53283b735067e65c68f233a361cac6b))

## [1.21.0](https://github.com/onecli/onecli/compare/v1.20.0...v1.21.0) (2026-05-05)


### Features

* add cloud-only apps framework, credential header injection, and user provisioning schema ([#247](https://github.com/onecli/onecli/issues/247)) ([16dfe1a](https://github.com/onecli/onecli/commit/16dfe1a1dba49ce8070fbdd979719021b03517bf))
* generic OAuth interface, pro app badges, and credential resolution ([#249](https://github.com/onecli/onecli/issues/249)) ([ed2474f](https://github.com/onecli/onecli/commit/ed2474fcc6951c8cc552b7f2f4558629f5992b42))


### Bug Fixes

* center dashboard content and unify page widths ([#250](https://github.com/onecli/onecli/issues/250)) ([31b78d1](https://github.com/onecli/onecli/commit/31b78d160db78908c512d22f45ccfb4737b9075e))

## [1.20.0](https://github.com/onecli/onecli/compare/v1.19.1...v1.20.0) (2026-05-05)


### Features

* add OpenAI secret type, WebSocket proxy, and SecretInput component ([#244](https://github.com/onecli/onecli/issues/244)) ([a740187](https://github.com/onecli/onecli/commit/a7401879ee88dcdc7cf3e20ead505d2471febd11))
* add Todoist app integration ([#242](https://github.com/onecli/onecli/issues/242)) ([8accd63](https://github.com/onecli/onecli/commit/8accd63b7a65bb8a2816536eeec3fdc079a5663b))
* make app and gateway ports configurable for multi-user hosts ([#227](https://github.com/onecli/onecli/issues/227)) ([ea4118e](https://github.com/onecli/onecli/commit/ea4118e5e3b0349681f2ca07c97b905e8f0d965e))
* support ONECLI_VERSION env var in install script ([#246](https://github.com/onecli/onecli/issues/246)) ([197d2f9](https://github.com/onecli/onecli/commit/197d2f95d6b485b47cd2d12536cea0484098fb80))


### Bug Fixes

* GitHub config to clarify OAuth App credentials ([#245](https://github.com/onecli/onecli/issues/245)) ([6ba8ae3](https://github.com/onecli/onecli/commit/6ba8ae394f7af0f4e4cb4be0acdfc0d5cd5ce084))
* split Secrets tab into Custom/LLMs, swap logo to PNG, fix settings redirect ([#241](https://github.com/onecli/onecli/issues/241)) ([b73c8a3](https://github.com/onecli/onecli/commit/b73c8a32ef720d2e5853fdc620e1c8f122080d25))

## [1.19.1](https://github.com/onecli/onecli/compare/v1.19.0...v1.19.1) (2026-05-03)


### Bug Fixes

* inject OAuth bearer on Google batch endpoints ([#237](https://github.com/onecli/onecli/issues/237)) ([5fa436d](https://github.com/onecli/onecli/commit/5fa436da21e31951f0ba48fa3038b86701d4f23b))
* resolve mobile layout issues and update session handling ([#230](https://github.com/onecli/onecli/issues/230)) ([bca6873](https://github.com/onecli/onecli/commit/bca68733e914a6a7da19a3e31cf03e8392627143))

## [1.19.0](https://github.com/onecli/onecli/compare/v1.18.6...v1.19.0) (2026-04-30)


### Features

* add Jira and Confluence app integrations with Atlassian OAuth ([#222](https://github.com/onecli/onecli/issues/222)) ([0b7cd8e](https://github.com/onecli/onecli/commit/0b7cd8e812763ab6f5bd4487408e6f858871a657))
* add secret injection in query parameters ([#194](https://github.com/onecli/onecli/issues/194)) ([0956ec6](https://github.com/onecli/onecli/commit/0956ec62f34b593f5ad432027e0c1f2ed7869e72))
* add Vertex AI integration with ADC import and token endpoint interception ([#224](https://github.com/onecli/onecli/issues/224)) ([3832ac6](https://github.com/onecli/onecli/commit/3832ac6c8ce3862ec1e63a438324bbfdb0c35f7d))
* add YouTube app integration for playlist management ([#221](https://github.com/onecli/onecli/issues/221)) ([5c43421](https://github.com/onecli/onecli/commit/5c43421c4d38a351502e4afd927feda4a73b8bed))


### Bug Fixes

* detect postgres port conflict in installer ([#214](https://github.com/onecli/onecli/issues/214)) ([6c6017c](https://github.com/onecli/onecli/commit/6c6017ce323e5b080f263ce82f89a3f74eb60763))
* harden secret param injection — security, UX, and correctness ([#218](https://github.com/onecli/onecli/issues/218)) ([aa5941b](https://github.com/onecli/onecli/commit/aa5941b6da93972017f5b10a483fad2758952f7d))
* secret dialog examples and overflow ([#217](https://github.com/onecli/onecli/issues/217)) ([e3ce339](https://github.com/onecli/onecli/commit/e3ce339431989b21aa68ef069f2e453f5956ec0b))

## [1.18.6](https://github.com/onecli/onecli/compare/v1.18.5...v1.18.6) (2026-04-27)


### Bug Fixes

* add version to health endpoint and dashboard user menu ([#211](https://github.com/onecli/onecli/issues/211)) ([126ed12](https://github.com/onecli/onecli/commit/126ed12a92e3784bb5623e1f31f05ad53e804d05))

## [1.18.5](https://github.com/onecli/onecli/compare/v1.18.4...v1.18.5) (2026-04-27)


### Bug Fixes

* roll back loopback session auth ([#201](https://github.com/onecli/onecli/issues/201)) and installer bind-host change ([#206](https://github.com/onecli/onecli/issues/206)) ([#209](https://github.com/onecli/onecli/issues/209)) ([e854fe5](https://github.com/onecli/onecli/commit/e854fe52416cf6a07fddef66525a25b4b8aa4335))

## [1.18.4](https://github.com/onecli/onecli/compare/v1.18.3...v1.18.4) (2026-04-27)


### Bug Fixes

* bind installer API to loopback so fresh bare-metal installs can auth ([#206](https://github.com/onecli/onecli/issues/206)) ([6bde3d4](https://github.com/onecli/onecli/commit/6bde3d40b5ad8eae0fb0a4a67ef8e3a8a2a2735f))

## [1.18.3](https://github.com/onecli/onecli/compare/v1.18.2...v1.18.3) (2026-04-26)


### Bug Fixes

* improve gateway telemetry, app connections, and dashboard header ([#204](https://github.com/onecli/onecli/issues/204)) ([7a374eb](https://github.com/onecli/onecli/commit/7a374eb7f036518c132a504b9f4b593bc6e4fcb0))
* restrict local mode session auth to loopback requests ([#201](https://github.com/onecli/onecli/issues/201)) ([81d4352](https://github.com/onecli/onecli/commit/81d4352e23b7414a03b2a5eb8821aee499d01d48))

## [1.18.2](https://github.com/onecli/onecli/compare/v1.18.1...v1.18.2) (2026-04-22)


### Bug Fixes

* mobile layout fixes, Slack channel support, and deploy UX improvements ([#199](https://github.com/onecli/onecli/issues/199)) ([8054787](https://github.com/onecli/onecli/commit/80547874745ec3803dd30176aba27f07ffd2747f))

## [1.18.1](https://github.com/onecli/onecli/compare/v1.18.0...v1.18.1) (2026-04-20)


### Bug Fixes

* deploy pages, migration export, schema updates ([#196](https://github.com/onecli/onecli/issues/196)) ([1747791](https://github.com/onecli/onecli/commit/1747791016bc2bf8f8445682ab51e2d72eee1abb))

## [1.18.0](https://github.com/onecli/onecli/compare/v1.17.0...v1.18.0) (2026-04-16)


### Features

* add "Request an app" card to apps grid ([#189](https://github.com/onecli/onecli/issues/189)) ([0137ea4](https://github.com/onecli/onecli/commit/0137ea4e57960852e5c5ac044bd8fa7eb0af53df))

## [1.17.0](https://github.com/onecli/onecli/compare/v1.16.0...v1.17.0) (2026-04-16)


### Features

* multi-account connections, credential_not_found and access_restricted responses ([#187](https://github.com/onecli/onecli/issues/187)) ([8624335](https://github.com/onecli/onecli/commit/86243351641332f04fd12f00484bc40a95b66a56))

## [1.16.0](https://github.com/onecli/onecli/compare/v1.15.1...v1.16.0) (2026-04-14)


### Features

* broaden access_restricted to cover secrets and app connections, add ResolvedRules struct, improve gateway cache auth ([#185](https://github.com/onecli/onecli/issues/185)) ([b6492a4](https://github.com/onecli/onecli/commit/b6492a4b91c5653d4eeb0a98991406e7fdee0f3e))
* credential_not_found for unknown hosts, MITM all authenticated traffic, auth-related 400 handling ([#186](https://github.com/onecli/onecli/issues/186)) ([8cd44ce](https://github.com/onecli/onecli/commit/8cd44ce6bc31c136b7d21b6ba26279fe295db8cf))


### Bug Fixes

* resolve injection and policy rules per request instead of freezing at CONNECT time ([#178](https://github.com/onecli/onecli/issues/178)) ([19d159f](https://github.com/onecli/onecli/commit/19d159f5f324ebaf1d4aaa103389fead74af96cc))

## [1.15.1](https://github.com/onecli/onecli/compare/v1.15.0...v1.15.1) (2026-04-10)


### Bug Fixes

* approval refinements — agent identifier, body streaming, guard cleanup ([#175](https://github.com/onecli/onecli/issues/175)) ([a468bb6](https://github.com/onecli/onecli/commit/a468bb6ccea82061aaf7e4d37b97a6bf8480b7b6))

## [1.15.0](https://github.com/onecli/onecli/compare/v1.14.2...v1.15.0) (2026-04-09)


### Features

* add manual approval policy action for gateway requests ([#172](https://github.com/onecli/onecli/issues/172)) ([632ccab](https://github.com/onecli/onecli/commit/632ccab84c79eadec43cf4b16597e6afc8663510))


### Bug Fixes

* remove NEXTAUTH_SECRET fallback that forced OAuth mode ([#173](https://github.com/onecli/onecli/issues/173)) ([b602f1b](https://github.com/onecli/onecli/commit/b602f1b887143f03e0d6650d1170d97fcbdc4f4b))

## [1.14.2](https://github.com/onecli/onecli/compare/v1.14.1...v1.14.2) (2026-04-08)


### Bug Fixes

* refactor gateway, add unconnected app response, centralize env vars ([#170](https://github.com/onecli/onecli/issues/170)) ([2290c50](https://github.com/onecli/onecli/commit/2290c500a3756abca3bc7d3f0805a88aca7ced8b))

## [1.14.1](https://github.com/onecli/onecli/compare/v1.14.0...v1.14.1) (2026-04-06)


### Bug Fixes

* add env defaults check and loading skeletons for connect URL param ([#168](https://github.com/onecli/onecli/issues/168)) ([9e84f3e](https://github.com/onecli/onecli/commit/9e84f3e5fdea843871e922ac0ec86f0f903a61e0))

## [1.14.0](https://github.com/onecli/onecli/compare/v1.13.0...v1.14.0) (2026-04-06)


### Features

* add loading skeletons, fix content flash, and URL-driven connect ([#166](https://github.com/onecli/onecli/issues/166)) ([dc7e607](https://github.com/onecli/onecli/commit/dc7e6076a711670a57ad492b36a37c36a976e15c))


### Bug Fixes

* add GET /api/apps/[provider] route with setup hint ([#167](https://github.com/onecli/onecli/issues/167)) ([28db4c3](https://github.com/onecli/onecli/commit/28db4c3851dc382d4a301edc805e2a622972c284))
* add loading skeletons and prefetch tab routes for instant navigation ([#164](https://github.com/onecli/onecli/issues/164)) ([aa00bce](https://github.com/onecli/onecli/commit/aa00bce51d22d8fff2e7adc6a4f089fd0e39e0c4))

## [1.13.0](https://github.com/onecli/onecli/compare/v1.12.1...v1.13.0) (2026-04-06)


### Features

* add /api/apps REST routes for CLI app connections ([#160](https://github.com/onecli/onecli/issues/160)) ([8e68d35](https://github.com/onecli/onecli/commit/8e68d35d70fb72291590d1c83bbf438cbc4ffedb))


### Bug Fixes

* autofill secret name from Anthropic key type ([#156](https://github.com/onecli/onecli/issues/156)) ([8c4e2a3](https://github.com/onecli/onecli/commit/8c4e2a32bb8dda1f9b71df8c66e787b13b22da19))

## [1.12.1](https://github.com/onecli/onecli/compare/v1.12.0...v1.12.1) (2026-04-05)


### Bug Fixes

* configurable bind host for Docker port bindings ([#153](https://github.com/onecli/onecli/issues/153)) ([97a36d1](https://github.com/onecli/onecli/commit/97a36d174054403df6322fc009a849cd4538c593))
* encrypt Bitwarden vault session state at rest in connection_data ([#146](https://github.com/onecli/onecli/issues/146)) ([e6de1e6](https://github.com/onecli/onecli/commit/e6de1e6a654c08cba8995c68986b81af5860849c))
* pre-fill secret name with "Anthropic Token" for anthropic type ([#157](https://github.com/onecli/onecli/issues/157)) ([86444e0](https://github.com/onecli/onecli/commit/86444e006e74eb0a94d42229518d2c2285ebeae4))

## [1.12.0](https://github.com/onecli/onecli/compare/v1.11.0...v1.12.0) (2026-04-03)


### Features

* add HTTP proxy support alongside HTTPS ([#150](https://github.com/onecli/onecli/issues/150)) ([ec24fba](https://github.com/onecli/onecli/commit/ec24fbade5527671480c0b0c4541c90736f278fa))


### Bug Fixes

* add missing error handling in OAuth token exchange and credential decryption ([#148](https://github.com/onecli/onecli/issues/148)) ([d9e70c6](https://github.com/onecli/onecli/commit/d9e70c69bba6b42d086e27b00f2de28da91235d5))
* **gateway:** add GATEWAY_SKIP_VERIFY_HOSTS for selective TLS skip ([#145](https://github.com/onecli/onecli/issues/145)) ([962d948](https://github.com/onecli/onecli/commit/962d948b54cc061d50a956f18b5c810c2c221f24))

## [1.11.0](https://github.com/onecli/onecli/compare/v1.10.0...v1.11.0) (2026-04-02)


### Features

* add 11 Google Workspace apps and inline BYOC config dialog ([#140](https://github.com/onecli/onecli/issues/140)) ([82c717a](https://github.com/onecli/onecli/commit/82c717ad7f9d13511e43c2d9cde3f85382929eb8))


### Bug Fixes

* update README quick start to lead with install script ([#143](https://github.com/onecli/onecli/issues/143)) ([6deed12](https://github.com/onecli/onecli/commit/6deed120bf827a20c3df0022cae5a80d955b0c43))

## [1.10.0](https://github.com/onecli/onecli/compare/v1.9.0...v1.10.0) (2026-03-31)


### Features

* add Google Drive app integration with path-prefix routing ([#136](https://github.com/onecli/onecli/issues/136)) ([4745147](https://github.com/onecli/onecli/commit/4745147f7fd7ceb86035ac712675a22ba9ed742b))
* unified credential access dialog and always-visible connect button ([#138](https://github.com/onecli/onecli/issues/138)) ([0b20830](https://github.com/onecli/onecli/commit/0b2083068ea6910786ac91f4d91afb5b10665ce4))

## [1.9.0](https://github.com/onecli/onecli/compare/v1.8.0...v1.9.0) (2026-03-31)


### Features

* add Gmail app with OAuth token refresh and BYOC support ([#130](https://github.com/onecli/onecli/issues/130)) ([41c2a83](https://github.com/onecli/onecli/commit/41c2a833a09b14fb2073f93e9fb8fdc2ca83bf2b))
* add Google Calendar app integration and rename google to gmail ([#135](https://github.com/onecli/onecli/issues/135)) ([64e080c](https://github.com/onecli/onecli/commit/64e080c46c16796d354ed667c62f49cf5e420431))
* add Resend integration and API key connection type ([#133](https://github.com/onecli/onecli/issues/133)) ([86010ef](https://github.com/onecli/onecli/commit/86010ef5ca262f982b4011b209d037fd59971275))

## [1.8.0](https://github.com/onecli/onecli/compare/v1.7.2...v1.8.0) (2026-03-29)


### Features

* add google_oauth secret type with form-body injection ([#123](https://github.com/onecli/onecli/issues/123)) ([b99798b](https://github.com/onecli/onecli/commit/b99798b2f3ef1c7299135dead715a5b2d10dbb64))
* app connections with OAuth flow and gateway credential injection ([#127](https://github.com/onecli/onecli/issues/127)) ([aa8ec62](https://github.com/onecli/onecli/commit/aa8ec62ac4c11e1805ba77c7c60620769cf1d995))


### Bug Fixes

* handle app-configure postMessage and suppress body hydration warning ([#128](https://github.com/onecli/onecli/issues/128)) ([6c22837](https://github.com/onecli/onecli/commit/6c228371b6f5f42fc1b3f3875a8ebfd2a345378c))

## [1.7.2](https://github.com/onecli/onecli/compare/v1.7.1...v1.7.2) (2026-03-26)


### Bug Fixes

* add API key auth to gateway and server-side cache invalidation ([#118](https://github.com/onecli/onecli/issues/118)) ([70fdfa8](https://github.com/onecli/onecli/commit/70fdfa84c1650ed52f869b996fc73b2b9e808acb))

## [1.7.1](https://github.com/onecli/onecli/compare/v1.7.0...v1.7.1) (2026-03-26)


### Bug Fixes

* enable automatic container restart on failure or system reboot ([#112](https://github.com/onecli/onecli/issues/112)) ([c933ad9](https://github.com/onecli/onecli/commit/c933ad91efa1b65e92df7a1d34fefbcc7b01d4eb))
* invalidate gateway cache on secret and rule mutations ([#117](https://github.com/onecli/onecli/issues/117)) ([9966c98](https://github.com/onecli/onecli/commit/9966c981beb2035a7587b48bb9ebb36e72ccdf61)), closes [#116](https://github.com/onecli/onecli/issues/116)
* postgres18 data mount ([#111](https://github.com/onecli/onecli/issues/111)) ([dee1206](https://github.com/onecli/onecli/commit/dee120660e2616f2b45fe28c79af8be71d3644ac))

## [1.7.0](https://github.com/onecli/onecli/compare/v1.6.0...v1.7.0) (2026-03-25)


### Features

* add audit logging for sensitive operations ([#103](https://github.com/onecli/onecli/issues/103)) ([4429e1f](https://github.com/onecli/onecli/commit/4429e1fcedfc90b849ddcc8121ce249a31b8f368))


### Bug Fixes

* don't follow redirects server-side in MITM proxy ([#108](https://github.com/onecli/onecli/issues/108)) ([bdab279](https://github.com/onecli/onecli/commit/bdab279d71843af61318b22d64941b97e9f3dde2))
* rewrite denormalize migration to handle non-empty tables ([#106](https://github.com/onecli/onecli/issues/106)) ([a6e75b7](https://github.com/onecli/onecli/commit/a6e75b7816a58eb8d06e42ab24ab4135a46c2811))

## [1.6.0](https://github.com/onecli/onecli/compare/v1.5.5...v1.6.0) (2026-03-25)


### Features

* add account layer for multi-tenant workspace scoping ([#98](https://github.com/onecli/onecli/issues/98)) ([4057a3f](https://github.com/onecli/onecli/commit/4057a3f899baa544004fbeba7ff485e1ed421877))


### Bug Fixes

* missing Authority Key Identifier in MITM leaf certificates ([#100](https://github.com/onecli/onecli/issues/100)) ([3d26e8d](https://github.com/onecli/onecli/commit/3d26e8db76314bbeb6206a42f1a879d23dc32db2))
* preserve Content-Length header in MITM responses ([#102](https://github.com/onecli/onecli/issues/102)) ([21ee091](https://github.com/onecli/onecli/commit/21ee09165f36e62d8e5d152bf822c7852cf77a46))

## [1.5.5](https://github.com/onecli/onecli/compare/v1.5.4...v1.5.5) (2026-03-24)


### Bug Fixes

* prisma migration ([#94](https://github.com/onecli/onecli/issues/94)) ([ea56564](https://github.com/onecli/onecli/commit/ea5656416eb2a47b68fa6c158f6d083c43c4ce92))

## [1.5.4](https://github.com/onecli/onecli/compare/v1.5.3...v1.5.4) (2026-03-23)


### Bug Fixes

* auto-create default agent on first container-config call ([#92](https://github.com/onecli/onecli/issues/92)) ([e690665](https://github.com/onecli/onecli/commit/e690665d2c54912d2db92a3fa90eb3af2edfdd69))

## [1.5.3](https://github.com/onecli/onecli/compare/v1.5.2...v1.5.3) (2026-03-23)


### Bug Fixes

* update gateway SQL queries to use pluralized table names ([#90](https://github.com/onecli/onecli/issues/90)) ([191ac57](https://github.com/onecli/onecli/commit/191ac57400bd0f8c417420ef6208684dfa8fe380))

## [1.5.2](https://github.com/onecli/onecli/compare/v1.5.1...v1.5.2) (2026-03-23)


### Bug Fixes

* auth login flow, schema migrations, and UI updates ([#88](https://github.com/onecli/onecli/issues/88)) ([a05fedd](https://github.com/onecli/onecli/commit/a05feddc8b40e66eb00344e0896d787e42d89130))

## [1.5.1](https://github.com/onecli/onecli/compare/v1.5.0...v1.5.1) (2026-03-23)


### Bug Fixes

* redesign rule dialog with two-step flow and brand colors ([#85](https://github.com/onecli/onecli/issues/85)) ([296d878](https://github.com/onecli/onecli/commit/296d878b11d1f055e1e2971d9ef256c856390a5a))
* restructure settings with sub-navigation and reorder main nav ([#87](https://github.com/onecli/onecli/issues/87)) ([a1e6f3a](https://github.com/onecli/onecli/commit/a1e6f3af0b01b756a9fd097deeeeab08f486a21b))

## [1.5.0](https://github.com/onecli/onecli/compare/v1.4.2...v1.5.0) (2026-03-22)


### Features

* add rate limit policy rules ([#84](https://github.com/onecli/onecli/issues/84)) ([f2109c2](https://github.com/onecli/onecli/commit/f2109c21ec4b6ffa629d81ae9cc16ae74d1e25e4))


### Bug Fixes

* add loading states to sign-in, sign-out, and demo dialog ([#82](https://github.com/onecli/onecli/issues/82)) ([2fc30b4](https://github.com/onecli/onecli/commit/2fc30b402700285828b353eaf82209241337016a))

## [1.4.2](https://github.com/onecli/onecli/compare/v1.4.1...v1.4.2) (2026-03-22)


### Bug Fixes

* rename indexes and foreign keys to snake_case ([#81](https://github.com/onecli/onecli/issues/81)) ([bc9705c](https://github.com/onecli/onecli/commit/bc9705c1d362537d124ab99d7d45cc88db4f9f7c))
* route all server output through pino JSON in production ([#79](https://github.com/onecli/onecli/issues/79)) ([1d91ad1](https://github.com/onecli/onecli/commit/1d91ad110c4009a3c5a85a7a918e727079521ea7))

## [1.4.1](https://github.com/onecli/onecli/compare/v1.4.0...v1.4.1) (2026-03-20)


### Bug Fixes

* install OpenSSL dev headers in Docker build for ap-* crates ([#74](https://github.com/onecli/onecli/issues/74)) ([ebaf1e1](https://github.com/onecli/onecli/commit/ebaf1e17a2750f19dc12f04326ae08f5d580a6c6))

## [1.4.0](https://github.com/onecli/onecli/compare/v1.3.0...v1.4.0) (2026-03-20)


### Features

* Bitwarden vault support ([#60](https://github.com/onecli/onecli/issues/60)) ([8bdc9e2](https://github.com/onecli/onecli/commit/8bdc9e2095383d6f32c22bb5c55b55220ce86d9f))


### Bug Fixes

* add /api/auth/session endpoint for reliable user provisioning ([#71](https://github.com/onecli/onecli/issues/71)) ([0b8591e](https://github.com/onecli/onecli/commit/0b8591ed519576fa9d720951f0ece609213b1a72))

## [1.3.0](https://github.com/onecli/onecli/compare/v1.2.1...v1.3.0) (2026-03-19)


### Features

* add policy rules for gateway access control ([#66](https://github.com/onecli/onecli/issues/66)) ([2bfe568](https://github.com/onecli/onecli/commit/2bfe568886bd5334ec1811845024482cca552fbe))


### Bug Fixes

* use 127.0.0.1 in health check and reduce image size ([#68](https://github.com/onecli/onecli/issues/68)) ([aa0ca78](https://github.com/onecli/onecli/commit/aa0ca78748badd59351dbdbc443f7fe0d8c38e02))

## [1.2.1](https://github.com/onecli/onecli/compare/v1.2.0...v1.2.1) (2026-03-19)


### Bug Fixes

* add start_period and increase retries for postgres health check ([#63](https://github.com/onecli/onecli/issues/63)) ([789d285](https://github.com/onecli/onecli/commit/789d285e032dfe1b0dc69666613feee4133a6722))
* increase health check start_period for migrations ([#65](https://github.com/onecli/onecli/issues/65)) ([077fe84](https://github.com/onecli/onecli/commit/077fe84c84be14ab601a5d219103de3eb90bb05d))

## [1.2.0](https://github.com/onecli/onecli/compare/v1.1.6...v1.2.0) (2026-03-18)


### Features

* add per-agent secret permissions with selective mode ([#56](https://github.com/onecli/onecli/issues/56)) ([7d47647](https://github.com/onecli/onecli/commit/7d47647a832b1ee933e7c62b5e90b7dd207996db))
* default new agents to selective mode with anthropic secret ([#58](https://github.com/onecli/onecli/issues/58)) ([f7dbe7d](https://github.com/onecli/onecli/commit/f7dbe7de6cae7ab27d2a1de00c6708b07000f17e))


### Bug Fixes

* detect Anthropic auth mode from secret metadata for correct container env vars ([#61](https://github.com/onecli/onecli/issues/61)) ([2e42480](https://github.com/onecli/onecli/commit/2e42480597fd54c43f6214f69ade08f8317dac08))
* scope container-config anthropic secret lookup to agent's secret mode ([#62](https://github.com/onecli/onecli/issues/62)) ([1a794b7](https://github.com/onecli/onecli/commit/1a794b707a21f48b0efa6a7d5c2a3fcb9c406a39))

## [1.1.6](https://github.com/onecli/onecli/compare/v1.1.5...v1.1.6) (2026-03-16)


### Bug Fixes

* add gateway auth extractor, CORS, and user_id threading ([#52](https://github.com/onecli/onecli/issues/52)) ([98d071e](https://github.com/onecli/onecli/commit/98d071e8a98996e790e8f2c9f558c3ada10418bd))

## [1.1.5](https://github.com/onecli/onecli/compare/v1.1.4...v1.1.5) (2026-03-16)


### Bug Fixes

* add explicit bridge network to Docker Compose for reliable DNS resolution ([#49](https://github.com/onecli/onecli/issues/49)) ([369a0b5](https://github.com/onecli/onecli/commit/369a0b5e7eca9d7c7899d6a86a068705b944e03e))
* migrate gateway to Axum with direct DB access ([#46](https://github.com/onecli/onecli/issues/46)) ([d76445f](https://github.com/onecli/onecli/commit/d76445f5f7961afe1639c85abcc9fb29373e6475))
* remove unused gateway connect API route and shared secret ([#48](https://github.com/onecli/onecli/issues/48)) ([ed5e9a3](https://github.com/onecli/onecli/commit/ed5e9a3ebb0373a92dd845b5504f83915f63fbee))

## [1.1.4](https://github.com/onecli/onecli/compare/v1.1.3...v1.1.4) (2026-03-15)


### Bug Fixes

* seed default agent, demo secret, and API key on first dashboard load ([#44](https://github.com/onecli/onecli/issues/44)) ([0fca413](https://github.com/onecli/onecli/commit/0fca413ccf4d921e41ceb0fde13799c7b4f32be3))

## [1.1.3](https://github.com/onecli/onecli/compare/v1.1.2...v1.1.3) (2026-03-15)


### Bug Fixes

* add Discord link to README ([#39](https://github.com/onecli/onecli/issues/39)) ([4bb22ce](https://github.com/onecli/onecli/commit/4bb22ce420cf8b1fccf61a7b96d53715da394e12))
* enforce server-side session validation in all server actions ([#42](https://github.com/onecli/onecli/issues/42)) ([1232b51](https://github.com/onecli/onecli/commit/1232b51790090adb0abce7942759ac149d39d42d))
* replace embedded PGlite with PostgreSQL ([#43](https://github.com/onecli/onecli/issues/43)) ([db44f62](https://github.com/onecli/onecli/commit/db44f6215c0836625d568f93917ae36cf0cdf773))

## [1.1.2](https://github.com/onecli/onecli/compare/v1.1.1...v1.1.2) (2026-03-12)


### Bug Fixes

* correct encryption key generation command for zsh compatibility ([#34](https://github.com/onecli/onecli/issues/34)) ([f5ade32](https://github.com/onecli/onecli/commit/f5ade321fd9f357fb6a9aac4b5a99f83fd57b1af))
* update README with how-it-works section and copy cleanup ([#35](https://github.com/onecli/onecli/issues/35)) ([e43ca55](https://github.com/onecli/onecli/commit/e43ca55f7153bf69231dacf8507137b4e6194e2b))

## [1.1.1](https://github.com/onecli/onecli/compare/v1.1.0...v1.1.1) (2026-03-12)


### Bug Fixes

* add mise config, page header, and profile page ([#31](https://github.com/onecli/onecli/issues/31)) ([b984043](https://github.com/onecli/onecli/commit/b98404346c82927a7268e46b2dfe7f1be86386e0))

## [1.1.0](https://github.com/onecli/onecli/compare/v1.0.3...v1.1.0) (2026-03-12)


### Features

* add 'Try it' demo button in dashboard header ([#23](https://github.com/onecli/onecli/issues/23)) ([221cb6c](https://github.com/onecli/onecli/commit/221cb6c25f4dfc9e8852f4cf450d87e0d2a7ae19))


### Bug Fixes

* crop excess whitespace from logo animations ([#27](https://github.com/onecli/onecli/issues/27)) ([3d1d39a](https://github.com/onecli/onecli/commit/3d1d39a7c6aa7f9ddb868220f83204afcc977c74))

## [1.0.3](https://github.com/onecli/onecli/compare/v1.0.2...v1.0.3) (2026-03-12)


### Bug Fixes

* add setup error page with proxy-based config validation ([#21](https://github.com/onecli/onecli/issues/21)) ([4557579](https://github.com/onecli/onecli/commit/4557579032e650c11950d5c01aa74e4487dc15e4))

## [1.0.2](https://github.com/onecli/onecli/compare/v1.0.1...v1.0.2) (2026-03-11)


### Bug Fixes

* improve Docker publish performance with native ARM builds and cargo-chef ([#19](https://github.com/onecli/onecli/issues/19)) ([c7b02c2](https://github.com/onecli/onecli/commit/c7b02c24d6c3141c2ccd761c506d54a0f666353c))

## [1.0.1](https://github.com/onecli/onecli/compare/v1.0.0...v1.0.1) (2026-03-11)


### Bug Fixes

* add anthropic place holders ([#17](https://github.com/onecli/onecli/issues/17)) ([a359a26](https://github.com/onecli/onecli/commit/a359a26914932251cd44d0c9b8da7edea8a791bb))

## 1.0.0 (2026-03-11)


### Features

* add user API key, Docker setup, rename cognitoId ([#7](https://github.com/onecli/onecli/issues/7)) ([ebff179](https://github.com/onecli/onecli/commit/ebff179b5a680afbd5bdbf033510999ccd63a6be))
* remove unnecessary imp ([#8](https://github.com/onecli/onecli/issues/8)) ([17153bc](https://github.com/onecli/onecli/commit/17153bc9055192bb61c298d5a3bd3bc66defa8ba))
* runtime auth mode detection and auto-generated secrets ([#11](https://github.com/onecli/onecli/issues/11)) ([5c85631](https://github.com/onecli/onecli/commit/5c856317b23961ab65833dca973d162716c350e4))
* unify auth around agent tokens, add secrets ([#5](https://github.com/onecli/onecli/issues/5)) ([76ba39f](https://github.com/onecli/onecli/commit/76ba39f65cd8535c2612a5d426fa0e62e8047bac))


### Bug Fixes

* add release ([#13](https://github.com/onecli/onecli/issues/13)) ([f435bc3](https://github.com/onecli/onecli/commit/f435bc326d1ba25197a83dbcfb2306822e8dd66f))
* build ([#1](https://github.com/onecli/onecli/issues/1)) ([8de12d1](https://github.com/onecli/onecli/commit/8de12d18b806a2e91f2283f9f2867708a6e46287))
* claude md ([#2](https://github.com/onecli/onecli/issues/2)) ([fb4b528](https://github.com/onecli/onecli/commit/fb4b5285c4318bc943ab11f5152c4b1aa2280089))
* claude md ([#3](https://github.com/onecli/onecli/issues/3)) ([e9083fe](https://github.com/onecli/onecli/commit/e9083fe397a7663369bf3c2404d6eefbd77d4adc))
* initial ([bef6893](https://github.com/onecli/onecli/commit/bef689300d1dbe7ba5948ca23658c2727fc1b23a))
* **proxy:** improve auth handling and OAuth token detection ([#9](https://github.com/onecli/onecli/issues/9)) ([6443779](https://github.com/onecli/onecli/commit/644377991db82aa2e0cc8f63fc51a24695547907))
