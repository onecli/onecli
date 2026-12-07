<p align="center">
  <img alt="OneCLI, the vault for agents. An agent sends a request, the gateway adds the key from a box in the vault, and the request goes out. The key never leaves the vault." src="assets/hero.gif" width="100%">
</p>

<p align="center">
  <a href="#quick-start"><img alt="Quick start" src="assets/nav/start.png" height="42"></a>
  <a href="https://onecli.sh"><img alt="Website" src="assets/nav/website.png" height="42"></a>
  <a href="https://onecli.sh/docs"><img alt="Docs" src="assets/nav/docs.png" height="42"></a>
  <a href="https://discord.gg/PSztzsQB3g"><img alt="Discord" src="assets/nav/discord.png" height="42"></a>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-0b5530?style=flat-square"></a>
  <a href="https://trust.onecli.sh"><img alt="SOC 2 Type II" src="https://img.shields.io/badge/SOC%202-Type%20II-0b5530?style=flat-square"></a>
</p>

### <img alt="" src="assets/icons/logo.svg" width="24" height="29" align="absmiddle"> OneCLI

**OneCLI is an open-source vault for the keys your AI agents use.**

Put your API keys, LLM keys and connected apps in a vault, then connect an agent to it. The agent keeps calling GitHub, Stripe or OpenAI exactly as it does today, and the OneCLI gateway attaches the right key on the way out. The agent never gets the key itself, so there's nothing for it to print, log or leak.

> [!NOTE]
> **Are you an agent?** Run `onecli status` to check whether you're connected. If you aren't, run `onecli connect` and show your person the link and code it prints. They approve it, and you're connected.

<p align="center">
  <a href="#the-problem">The problem</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#works-with">Works with</a> ·
  <a href="#vaults">Vaults</a> ·
  <a href="#permissions">Permissions</a> ·
  <a href="#for-agents">For agents</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#security">Security</a>
</p>

<br>

<p align="center"><img alt="" src="assets/divider.svg" width="100%"></p>

<a id="the-problem"></a>

### <img alt="" src="assets/icons/problem.svg" width="24" height="29" align="absmiddle"> The problem

Agents like Claude Code, Hermes and OpenClaw can't do much without your GitHub token, your Stripe key, your Gmail login and an LLM key. Those usually end up pasted into a `.env` file, a prompt or a sandbox config. That goes wrong in three ways.

<table>
  <tr>
    <td width="33%" valign="top" align="center">
      <br>
      <img alt="" src="assets/icons/copy.svg" width="44" height="44">
      <h4>Copied everywhere</h4>
      <p>Each agent gets its own copy. Ask which agent used which key last week, and nobody knows.</p>
    </td>
    <td width="33%" valign="top" align="center">
      <br>
      <img alt="" src="assets/icons/rotate.svg" width="44" height="44">
      <h4>Never rotated</h4>
      <p>To change a key you'd have to hunt down every copy first. So the old one stays.</p>
    </td>
    <td width="33%" valign="top" align="center">
      <br>
      <img alt="" src="assets/icons/leak.svg" width="44" height="44">
      <h4>One injection away</h4>
      <p>A single prompt injection can get an agent to print a key, or post it somewhere it shouldn't.</p>
    </td>
  </tr>
</table>

<br>

<a id="how-it-works"></a>

### <img alt="" src="assets/icons/flow.svg" width="24" height="29" align="absmiddle"> How it works

<p align="center">
  <img alt="Your agent sends a normal API call with no key in it. The OneCLI gateway adds the key from the agent's vault and sends the same call on to GitHub." src="assets/how-it-works.gif" width="100%">
</p>

#### 1. Make a vault and put things in it

Each thing is an item: a connected app, an API key or an LLM key. The value is encrypted when you save it and nobody sees it again, you included.

<p align="center">
  <img alt="The OneCLI dashboard showing a vault called Engineering. It has five items: API keys for Linear, Sentry and Stripe, and LLM keys for OpenAI and Anthropic. Each row shows the host the key works on and what agents may do with it (always allowed, or needs approval) and when it was last used. Three agents are connected." src="assets/product-vault.png" width="100%">
</p>

#### 2. Connect an agent

Paste this prompt into the coding agent you already use, such as Claude Code or Codex, then approve its sign-in in your browser:

> [!TIP]
>
> ```text
> Use curl to read https://onecli.sh/docs/quickstart.md, then follow it to set up OneCLI for me.
> ```
>
> Or run `curl -fsSL https://onecli.sh/start | sh` in a terminal. It installs the CLI, signs you in and offers to start a coding agent it finds, with the same prompt.

That agent becomes your manager: it signs in as you and connects your other agents where they run. It never connects itself, so its own settings stay as they are. To connect another agent later, click **Connect an agent** on the vault's page and give the prompt it shows to your manager, or run `onecli connect` where the new agent runs and approve the link and code it prints. The new agent can run in an E2B or Daytona sandbox, in Docker, on a server of your own or on your own computer.

Each place you connect becomes one named agent with its own credential. The agent shows up on the vault's page, and you can disconnect it whenever you like.

#### 3. Leave the agent alone

It keeps making API calls the way it always did. The gateway looks up the vault's permission for that call, attaches the key and passes the request along. A key only ever goes to the host its item was made for.

<br>

<a id="works-with"></a>

### <img alt="" src="assets/icons/plug.svg" width="24" height="29" align="absmiddle"> Works with

<p align="center">
  <img alt="Agents: Claude Code, Codex, Cursor, Hermes, OpenClaw and OpenCode. Apps and keys: GitHub, Gmail, GitLab, Linear, Notion, Stripe, Sentry, HubSpot, Google Drive, Jira, Salesforce, Postgres, OpenAI, Anthropic, Vercel, Datadog, Supabase, PostHog, Google Calendar and more." src="assets/works-with.png" width="100%">
</p>

- **Agents:** Claude Code, Codex, Cursor, Hermes, OpenClaw, OpenCode, or one you wrote yourself. If it runs in a sandbox, in Docker, on a Linux server or on a Mac, it can connect. On Windows, use WSL.
- **Connected apps:** GitHub, GitLab, Gmail, Google Drive, Google Calendar, Linear, Notion, Jira, Salesforce, HubSpot, Sentry, Datadog and more, about 75 apps in all. Most of them sign in with OAuth, so there's no key to copy. On a self-hosted install, those need your own OAuth app first, which you add in Settings.
- **API keys and LLM keys:** Stripe, OpenAI, Anthropic, and anything else that takes a key. Postgres too.
- **Password managers:** a vault can also fetch keys on demand from [Bitwarden, 1Password or Keeper Security](docs/vault-integration.md), so they're never stored in OneCLI.

<br>

<p align="center"><img alt="" src="assets/divider.svg" width="100%"></p>

<a id="vaults"></a>

### <img alt="" src="assets/icons/vault.svg" width="24" height="29" align="absmiddle"> Vaults are the boundary

<p align="center">
  <img alt="Three vaults: Engineering, Support and Sales. Each vault holds its own items and has its own agents. One vault per agent, one vault per item, zero keys seen by agents." src="assets/vaults.png" width="100%">
</p>

A vault is a box of items with some agents plugged into it. What an agent can reach comes down to three rules:

- **One agent, one vault.** An agent can use everything in its vault and nothing else. If you connect a place that already holds an agent on another vault, it refuses. To really move the agent, connect again with `--replace`.
- **One item, one vault.** Items aren't shared between vaults. When two vaults need the same key, put a copy in each.
- **No per-agent rules.** Two agents on the same vault can do exactly the same things. If one of them should have less access, give it a smaller vault.

<br>

<a id="permissions"></a>

### <img alt="" src="assets/icons/approve.svg" width="24" height="29" align="absmiddle"> Permissions and approvals

<p align="center">
  <img alt="A GitHub item with three tools: List issues is set to always allow, Create pull request to needs approval, Delete branch to never. Next to it, a held request waits for a person to approve or deny." src="assets/permissions.png" width="100%">
</p>

Permissions live on the item, one tool at a time, and they apply to every agent on that vault.

| Setting                     | What happens to the request                                                                                                          |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| 🟢&nbsp;Always&nbsp;allow   | The gateway attaches the key and sends the request.                                                                                  |
| 🟡&nbsp;Needs&nbsp;approval | The request waits, for up to 3 minutes, until someone who can use the vault approves or denies it. If nobody answers, it isn't sent. |
| 🔴&nbsp;Never               | Blocked.                                                                                                                             |

Every new item starts as always allow: each tool of a connected app, and every API key and LLM key. An agent can use it right away. To make an action wait for a person, or to block it, change that tool's setting on the item.

<br>

<a id="for-agents"></a>

### <img alt="" src="assets/icons/agent.svg" width="24" height="29" align="absmiddle"> What the agent sees

An agent can ask what's in its vault. It gets back names, hosts, permissions and state. There is no command that returns a value.

```bash
# Is this agent connected, and to which vault?
onecli status

# The items it can use
onecli items

# Would this call be allowed?
onecli check POST https://api.github.com/repos/acme/app/issues

# Run one command through the gateway
onecli exec -- gh issue create --title "Flaky test"

# Missing something? Ask your person to add it
onecli request stripe
```

`onecli exec` works on an agent that's already running. To make it permanent, `onecli attach` writes the OneCLI skill and proxy settings into the agent's own config, and they apply from its next start.

The commands come from the [OneCLI CLI](https://github.com/onecli/onecli-cli): `curl -fsSL onecli.sh/cli/install | sh`. There are SDKs for [Node.js](https://github.com/onecli/node-sdk) and [Python](https://github.com/onecli/python-sdk) as well.

<br>

<p align="center"><img alt="" src="assets/divider.svg" width="100%"></p>

<a id="quick-start"></a>

### <img alt="" src="assets/icons/start.svg" width="24" height="29" align="absmiddle"> Quick start

<table>
<tr>
<td width="50%" valign="top">

#### <img alt="" src="assets/icons/cloud.svg" width="18" height="22" align="absmiddle"> OneCLI Cloud

Sign up at [onecli.sh](https://onecli.sh) and you're done. There's nothing to install.

You get **5,000 credits a month** at no cost. You spend one credit each time OneCLI adds a credential to a request. Blocked requests cost nothing.

</td>
<td width="50%" valign="top">

<a id="self-hosted"></a>

#### <img alt="" src="assets/icons/server.svg" width="18" height="22" align="absmiddle"> Self-hosted

```bash
git clone https://github.com/onecli/onecli.git && cd onecli
pnpm install
pnpm run setup
```

Setup runs the stack in Docker and prints its address when it finishes: http://localhost:10254 on macOS and Windows, the Docker bridge address (usually http://172.17.0.1:10254) on Linux. Open it, create your account and paste the prompt the dashboard shows into your coding agent. It includes your install's address.

</td>
</tr>
</table>

On Kubernetes, use the [Helm chart](charts/onecli/README.md): `helm install onecli oci://ghcr.io/onecli/charts/onecli`. The [self-hosting guide](docs/self-hosting.md) walks through both.

<br>

### <img alt="" src="assets/icons/cloud.svg" width="24" height="29" align="absmiddle"> Open source and OneCLI Cloud

Everything in this repository is Apache-2.0, and it's the whole product for one person: as many vaults, items and agents as you want, plus the gateway, the dashboard, the API and the CLI.

A team needs more than that: other people, vaults they share, single sign-on. That part is [OneCLI Cloud](https://onecli.sh), which we host.

|                                                                | Open source | OneCLI Cloud |
| -------------------------------------------------------------- | :---------: | :----------: |
| Vaults, items, agents, permissions and approvals               |     ✅      |      ✅      |
| Hosting                                                        |     You     |    OneCLI    |
| Members, invites and roles                                     |     ➖      |      ✅      |
| Vaults shared with chosen people                               |     ➖      |      ✅      |
| Shared items: keys and apps an admin shares with chosen vaults |     ➖      |      ✅      |
| Single sign-on, groups and user provisioning                   |     ➖      |      ✅      |

<br>

<a id="security"></a>

### <img alt="" src="assets/icons/shield.svg" width="24" height="29" align="absmiddle"> Security

- **Encrypted at rest.** Values are stored with AES-256-GCM and only decrypted at the moment a request needs them.
- **Write-only.** You can put a value in. No API route gives one back, whether the caller is an agent, the dashboard or the CLI.
- **Encrypted in transit.** On OneCLI Cloud the hop from the agent to the gateway is TLS as well. A self-hosted gateway takes agents over plain HTTP until you give it a certificate, so keep its port private.
- **Fails closed.** When the gateway can't tell whether a request is allowed, it doesn't send it.
- **SOC 2 Type II.** OneCLI Cloud has a SOC 2 Type II report. You can find it in the [trust center](https://trust.onecli.sh).

> [!NOTE]
> If you find a vulnerability, please report it through the [Security Policy](SECURITY.md) and not in a public issue.

<br>

### <img alt="" src="assets/icons/built.svg" width="24" height="29" align="absmiddle"> How it is built

| Part                          | Built with | What it does                                                                                                          |
| ----------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------- |
| [Gateway](apps/gateway)       | Rust       | Sits between your agents and the internet. Checks every request against the vault's permissions and attaches the key. |
| [API server](apps/api-server) | TypeScript | Vaults, items, agents, permissions and approvals, for the dashboard, the CLI and the SDKs.                            |
| [Dashboard](apps/web)         | Next.js    | Where you create vaults, add items, connect agents and answer approvals.                                              |

<br>

<p align="center"><img alt="" src="assets/divider.svg" width="100%"></p>

### <img alt="" src="assets/icons/heart.svg" width="24" height="29" align="absmiddle"> Contributing

We'd love the help. Start with the [Contributing Guide](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Contributions come in under the [Apache License 2.0](LICENSE), and [docs/development.md](docs/development.md) gets you a local setup.

<br>

### <img alt="" src="assets/icons/license.svg" width="24" height="29" align="absmiddle"> License

[Apache-2.0](LICENSE).

<br>

<p align="center">
  <img alt="" src="assets/icons/agent.svg" width="36" height="36">
  <img alt="" src="assets/icons/vault.svg" width="36" height="36">
  <img alt="" src="assets/icons/key.svg" width="36" height="36">
</p>
<p align="center">
  <sub>Agents use your keys. They never hold them.</sub>
</p>
