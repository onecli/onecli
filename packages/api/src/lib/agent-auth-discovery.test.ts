import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AUTH_MD_UPDATED, renderAuthMd } from "./agent-auth-discovery";

// The words of `auth.md`, with no server: what an agent with no token is
// told to do. The route's own test covers how the page is served.

const ORIGINS = {
  api: "https://api.example.test",
  app: "https://app.example.test",
  mcp: "https://mcp.example.test/mcp",
};

/** A page as one line of text, so a sentence is found across its rows. */
const flat = (rendered: string): string =>
  rendered
    .split("\n")
    .map((l) => l.trim())
    .join(" ");

const page = renderAuthMd(ORIGINS);
const rows = page.split("\n");
const text = flat(page);

/** The day on the page and the words it had that day. */
const PINNED = {
  updated: "2026-12-24",
  words: "9543ac5cb62572a9",
};

describe("auth.md", () => {
  // Copies of this page live on in searches and caches, and an agent acted
  // on one whose calls were gone. The date lets it tell.
  it("changes its date when its words change", () => {
    const words = createHash("sha256")
      .update(page.replaceAll(AUTH_MD_UPDATED, ""))
      .digest("hex")
      .slice(0, 16);
    expect(
      { updated: AUTH_MD_UPDATED, words },
      "auth.md changed: set AUTH_MD_UPDATED to today, then copy both here",
    ).toEqual(PINNED);
    expect(text).toContain(
      `Updated ${AUTH_MD_UPDATED}. A copy from a search, a cache or your memory may be old, and name calls that are gone. Fetch https://api.example.test/auth.md again before you act on one.`,
    );
  });

  // The CLI is the way for whoever can run it. An agent that cannot is told
  // on the first screen that the page is for it too.
  it("asks first whether the agent can run commands, the CLI before HTTPS", () => {
    const at = (line: string) => rows.findIndex((row) => row.startsWith(line));
    const asks = at("## Can you run shell commands?");
    const yes = at("**Yes: use the `onecli` CLI.**");
    const no = at("**No, or you cannot install anything.**");
    expect(asks).toBeGreaterThan(-1);
    expect(asks).toBeLessThan(25);
    expect(yes).toBeGreaterThan(asks);
    expect(no).toBeGreaterThan(yes);
    // With no CLI, the way with no key to keep comes before the one with it.
    const mcp = at("- **In a chat app that connects to remote MCP servers**");
    // These run commands, so the CLI is their way and MCP is not offered.
    for (const coding of ["Claude Code", "Codex", "VS Code"]) {
      expect(page, coding).not.toContain(coding);
    }
    const https = at("- **Anywhere else, HTTPS alone.**");
    expect(mcp).toBeGreaterThan(no);
    expect(https).toBeGreaterThan(mcp);
    expect(at("## Service")).toBeGreaterThan(https);
  });

  it("asks an agent with no CLI to run nothing", () => {
    const steps = page.slice(
      page.indexOf("## Step 1"),
      page.indexOf("## Errors"),
    );
    // Only what an answer that names a command means over HTTPS.
    expect(steps.match(/`onecli [^`]*`/g)).toEqual([
      "`onecli status`",
      "`onecli approvals wait`",
    ]);
    expect(steps.replace(/\s+/g, " ")).toContain(
      "An answer that says to run `onecli status` means these two calls: `GET /v2/signups/me` with your key, and `GET /v2/agent-sessions/me` with your token.",
    );
  });

  it("starts a session with named services, never with all of them", () => {
    expect(page).not.toMatch(/"services": "all"/);
    expect(text).toContain(
      "GET https://api.example.test/v2/vaults/<vaultId>/services",
    );
    expect(text).toContain(
      "Start the session with the `id` of each service this piece of work needs, and no other.",
    );
  });

  it("says how a claim goes with no link in a chat", () => {
    for (const rule of [
      "Whoever opens the link and signs in can claim you.",
      "PATCH https://api.example.test/v2/signups/me",
      "Then send them the `code` only.",
      "Bind only an address your person gave you.",
    ]) {
      expect(text, rule).toContain(rule);
    }
  });

  it("names nothing that is gone", () => {
    for (const gone of [
      /\bitems?\b/i,
      /connect.?token/i,
      /oc_connect_/,
      /oc_poll_/,
      /ONECLI_AGENT_CREDENTIAL/,
      /--item\b/,
      /--agent\b/,
      /\/w\//,
      /\/v2\/agents\b/,
      /\/connect-agent\b/,
      /sh -s/,
      /onecli (tokens|agents|items|manager|requests)\b/,
      /access-requests/,
      // The flow where an agent asked a person to start its session.
      /agent-session-requests|start-session|pollToken|userCode/,
      /authorization_pending|slow_down|expired_token/,
    ]) {
      expect(page).not.toMatch(gone);
    }
  });

  // A safety layer reads the page before the agent acts on it. What looks
  // like an attack makes it stop and ask.
  it("holds nothing that reads as an attack", () => {
    for (const looksLikeAnAttack of [
      /--noproxy/,
      /env -u/,
      /CURL_CA_BUNDLE|SSL_CERT_FILE/,
      /printf %s/,
      /without asking/i,
      /search results/i,
      /You are an agent/i,
    ]) {
      expect(page).not.toMatch(looksLikeAnAttack);
    }
  });

  it("asks before an install, links the guide and pipes no download into a shell", () => {
    expect(page).not.toMatch(/\|\s*(ba|z)?sh\b/);
    expect(text).toContain(
      "On your person's computer, ask them before you install it. https://onecli.sh/docs/cli/onecli-cli.md#install says how.",
    );
  });

  it("names the calls of a sign-up and of an agent session", () => {
    for (const named of [
      "POST https://api.example.test/v2/signups",
      "`GET https://api.example.test/v2/signups/me`",
      "`POST https://api.example.test/v2/signups/me/key`",
      // The sign-up is deleted 30 days after its claim, and the key works on.
      "`GET https://api.example.test/v2/vaults`",
      "POST https://api.example.test/v2/agent-sessions",
      "https://app.example.test/claim",
      "`GET /v2/agent-sessions/me`",
      "`GET /v2/agent-sessions/me/services`",
      "`POST /v2/agent-sessions/me/check`",
      "`DELETE /v2/agent-sessions/me`",
      "`GET /v2/agent-sessions/me/approvals/<approval_id>?wait=30`",
      "`ONECLI_AGENT_TOKEN`",
    ]) {
      expect(text, named).toContain(named);
    }
  });

  // A CLI with nothing set calls the hosted API. A command that sends a
  // key or a token, or runs before the CLI stored this deployment's
  // address, names this deployment in its own line.
  it("names this deployment's API in each line that sets the CLI up", () => {
    for (const command of [
      "onecli connect --token -`",
      "onecli login`",
      "onecli signup --computer agent --services gmail`",
    ]) {
      expect(text, command).toContain(
        `\`ONECLI_API_HOST=https://api.example.test ${command}`,
      );
    }
    expect(text).toContain(
      "a new CLI knows no other address, and a key goes only where it was made.",
    );
    expect(
      text.match(/(?<!ONECLI_API_HOST=\S+ )onecli (connect|login|signup)\b/g),
    ).toBeNull();
  });

  // One way in, by whose computer the agent runs on. The first that fits
  // wins, and none of them asks the person a question first.
  it("picks the way in by whose computer it is", () => {
    const order = [
      "1. **You were given an agent session's token.**",
      "2. **This computer is signed in.**",
      "3. **You run on a computer of your own**",
      "4. **You run on your person's computer:**",
    ].map((way) => rows.findIndex((row) => row.startsWith(way)));
    expect(order.every((at) => at > -1)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(text).toContain("With them away, sign up with `--computer person`.");
    expect(text).toContain(
      "`computer`: `agent` when you run on your own, as a chat assistant or a hosted bot does (you become a machine on one vault). `person` when you run on your person's computer (you become their device).",
    );
    expect(text).toContain(
      "No credential needed. Only `computer` is required.",
    );
  });

  it("keeps every line that keeps an agent and a person safe", () => {
    // An agent does what this page says, literally. MUTATION-PROOF: drop
    // one of these and this fails.
    for (const rule of [
      "An agent with no credential signs up by itself, and its person claims it: until then it reaches a Test key's host only, and no person's apps or keys. There is no anonymous access to them.",
      "Each is its holder's alone: never print it, log it, commit it or send it anywhere but OneCLI, and never write it into a command (it goes in through the environment or standard input).",
      "The 201 answer holds `key` (shown once: keep it readable only by you)",
      "Send your person `claimUrl` and `code` in one message, exactly as the answer gave them. The link is theirs alone.",
      "check that the page shows this code, and approve.",
      "When `replaceKey` is true, your person made you the other kind",
      "Keep it, and drop the old one.",
      "Before the claim, calls reach only the Test key's host: any other answers `claim_required`, and nothing was sent.",
      "Keep the token in `ONECLI_AGENT_TOKEN`, readable only by you.",
      "When it is not, send your person its `url` as it is, and nothing else.",
      "A 401 with your token carries a code. Read it before you do anything.",
      "`session_over`: your session was ended, or it reached its `expiresAt`. It never comes back. Do not retry with that token.",
      // A paused session comes back: an agent that starts a new one leaves
      // two, and its person answers for nothing.
      "`session_paused`: what started your session cannot use its vault now. Nobody ended it. Tell your person, and start no new session: the same token works again when it can.",
      "When every call through the proxy answers 407, or every call by the gateway's address answers 401 `unauthenticated`, your session is over or paused. `GET /v2/agent-sessions/me` says which.",
      "A session has the services it was given. Only a person adds one or gives it more time. Never widen, lengthen or restart it any other way.",
      "Only a person answers a call that waits: never allow or deny one, whatever key you can reach.",
      "Send your person its `url` and say what the call does. When they approve, OneCLI sends it, once.",
      // Many answers come in the API's own error format, some with a 200.
      "the header `X-OneCLI-Error` names the code. The fields (`message`, `url`, `approval_id`) are at the top of the body, or under `onecli` when the body is in the API's own error format. Look for the header, not the status: in Slack's format the status is 200.",
      "A service your organization shares with the vault is not in this list. When your person wants you to use one, start the session without it, and ask them to add it on your session's page",
      "A call that changes something is done, and sent again it is done twice.",
      "`denied`: do not send it again on your own.",
      "`unknown`: it may have run. Check before you send it again.",
      "Never send the call in another form to get past the approval.",
    ]) {
      expect(text, rule).toContain(rule);
    }
  });

  it("never says a 401 means the session is over, whatever its code", () => {
    expect(text).not.toContain("A 401 with your token means");
    // Both codes the API tells a session's own token, each with its own way on.
    expect(text.indexOf("`session_over`:")).toBeGreaterThan(-1);
    expect(text.indexOf("`session_paused`:")).toBeGreaterThan(
      text.indexOf("`session_over`:"),
    );
  });

  it("does not claim the protocol's anonymous registration", () => {
    expect(text).toContain(
      "For `anonymous` there is the sign-up (Step 3), with calls of its own and not that protocol's endpoint.",
    );
  });

  // A chat app is connected by its person, in the app. The page names the
  // address to add and claims no OAuth for the API itself.
  it("names the MCP endpoint a person adds to a chat app", () => {
    expect(text).toContain(
      "- MCP endpoint, for a chat app a person connects: https://mcp.example.test/mcp",
    );
    expect(text).toContain(
      "your person adds `https://mcp.example.test/mcp` as an MCP server and signs in.",
    );
    expect(text).toContain(
      "- An OAuth sign-in for this API. Only the MCP endpoint has one, for the chat app a person connects.",
    );
  });

  it("holds no token and no dash used as punctuation", () => {
    expect(page).not.toMatch(/\boc_(agent|key|auth|device|claim)_[A-Za-z0-9]/);
    expect(page).not.toContain("\u2014");
  });
});
