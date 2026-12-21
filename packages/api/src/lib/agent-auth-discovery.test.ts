import { describe, expect, it } from "vitest";
import { renderAuthMd } from "./agent-auth-discovery";

// The words of `auth.md`, with no server: what an agent with no token is
// told to do. The route's own test covers how the page is served.

const ORIGINS = {
  api: "https://api.example.test",
  app: "https://app.example.test",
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

describe("auth.md", () => {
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
    // The one download piped into a shell is the CLI's installer, after
    // the ways in.
    expect(page.match(/\|\s*sh\b/g)).toHaveLength(1);
    expect(rows.findIndex((r) => /\|\s*sh\b/.test(r))).toBeGreaterThan(
      rows.findIndex((r) => r.startsWith("4. **You run on your person's")),
    );
  });

  it("names the calls of a sign-up and of an agent session", () => {
    for (const named of [
      "POST https://api.example.test/v2/signups",
      "`GET https://api.example.test/v2/signups/me`",
      "`POST https://api.example.test/v2/signups/me/key`",
      "POST https://api.example.test/v2/agent-sessions",
      "https://app.example.test/claim",
      "`GET /v2/agent-sessions/me`",
      "`GET /v2/agent-sessions/me/services`",
      "`POST /v2/agent-sessions/me/check`",
      "`DELETE /v2/agent-sessions/me`",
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
    expect(text).toContain("sign up with `computer` set to `agent`");
    expect(text).toContain(
      "With them away, sign up with `computer` set to `person`.",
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
      "Before the claim, calls reach only the Test key's host: any other answers 403 `claim_required`, and nothing was sent.",
      "Keep the token in `ONECLI_AGENT_TOKEN`, readable only by you.",
      "When it is not, send your person its `url` as it is, and nothing else.",
      "A 401 with your token carries a code. Read it before you do anything.",
      "`session_over`: your session was ended, or it reached its `expiresAt`. It never comes back. Do not retry with that token.",
      // A paused session comes back: an agent that starts a new one leaves
      // two, and its person answers for nothing.
      "`session_paused`: what started your session cannot use its vault now. Nobody ended it. Tell your person, and start no new session: the same token works again when it can.",
      "When every call through the proxy answers 407, your session is over or paused. `GET /v2/agent-sessions/me` says which.",
      "A session has the services it was given. Only a person adds one or gives it more time. Never widen, lengthen or restart it any other way.",
      "Only a person answers a held call: never allow or deny one, whatever key you can reach.",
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

  it("holds no token and no dash used as punctuation", () => {
    expect(page).not.toMatch(/\boc_(agent|key|auth|device|claim)_[A-Za-z0-9]/);
    expect(page).not.toContain("\u2014");
  });
});
