import { describe, expect, it } from "vitest";
import { renderAuthMd } from "./agent-auth-discovery";

// The words of `auth.md`, with no server: what an agent with no token is
// told to do. The route's own test covers how the page is served.

const page = renderAuthMd({
  api: "https://api.example.test",
  app: "https://app.example.test",
});
const text = page
  .split("\n")
  .map((l) => l.trim())
  .join(" ");

describe("auth.md", () => {
  it("names nothing that is gone", () => {
    for (const gone of [
      /\bitems?\b/i,
      /sign.?up/i,
      /connect.?token/i,
      /oc_connect_/,
      /ONECLI_AGENT_CREDENTIAL/,
      /\bcredential\b/i,
      /--item\b/,
      /--agent\b/,
      /\/w\//,
      /\/v2\/agents\b/,
      /\/connect-agent\b/,
      /sh -s/,
      /onecli (tokens|agents|items|signup|manager)\b/,
      // Only a person answers: the commands that answer are never offered.
      /onecli requests\b/,
    ]) {
      expect(page).not.toMatch(gone);
    }
  });

  it("names the calls and the variable of an agent session", () => {
    for (const named of [
      "POST https://api.example.test/v2/agent-session-requests",
      "POST https://api.example.test/v2/agent-session-requests/<id>/token",
      "https://app.example.test/start-session",
      "`GET /v2/agent-sessions/me`",
      "`GET /v2/agent-sessions/me/services`",
      "`POST /v2/agent-sessions/me/check`",
      "`POST /v2/access-requests`",
      "`DELETE /v2/agent-sessions/me`",
      "`ONECLI_AGENT_TOKEN`",
      `s=$(env -u CURL_CA_BUNDLE -u SSL_CERT_FILE curl --noproxy '*' -fsSL https://api.example.test/v1/install/connect) && printf %s "$s" | sh`,
    ]) {
      expect(text, named).toContain(named);
    }
  });

  // A CLI with nothing set calls the hosted API. A command that sends the
  // token, or runs before `connect` wrote `agent.env`, names this
  // deployment in its own line.
  it("names this deployment's API in each connect line", () => {
    expect(text).toContain(
      "`ONECLI_API_HOST=https://api.example.test onecli connect --from-env`, as it is.",
    );
    expect(text).toContain(
      "`ONECLI_API_HOST=https://api.example.test onecli connect` does Steps 3 to 5 for you.",
    );
    expect(text).toContain(
      "a new CLI knows no other address, and a token goes only where it was made",
    );
    // The one `connect` left bare comes after `agent.env` is written.
    expect(
      text.match(/(?<!ONECLI_API_HOST=\S+ )onecli connect\b[^`]*`/g) ?? [],
    ).toEqual(["onecli connect`"]);
    expect(text).toContain(
      "With the CLI, `onecli connect` writes all of this to `agent.env`.",
    );
  });

  it("keeps every line that keeps an agent and a person safe", () => {
    // An agent does what this page says, literally. MUTATION-PROOF: drop
    // one of these and this fails.
    for (const rule of [
      "A person approves every new agent session in their browser. There is no anonymous access and no way in without a person.",
      "It is yours alone. Never print it, log it, commit it or send it anywhere but OneCLI.",
      "Never write it into a command: it goes in through the environment or standard input.",
      "Never read, print or pass on a stored one, and never call the API with it yourself.",
      "Both read the token from that variable. Neither takes it as an argument.",
      "use a session the CLI starts with their sign-in. Use the commands.",
      "Never use them to give yourself or another agent what nobody asked you to give.",
      "Show your person `verificationUrl` and `userCode` together, in one message, exactly as the answer gave them.",
      "Never show them, or anyone, the `pollToken`.",
      "| 400 `access_denied` | Your person said no | Stop. Ask before you start again |",
      "| 400 `access_denied` with `details` | Your person approved, and the session could not be started. `details[0].issue` says why | Tell your person why, then start a new request |",
      "| 429 `rate_limited` | Too many calls from your address | Wait `Retry-After` seconds (60 at most on a poll), then poll again with the same `pollToken`. On the first call it can be up to an hour |",
      "| 400 `expired_token` | Nobody answered in time, or the session was already collected | Stop. Ask before you start again |",
      "Your session starts when you collect it, with this 200. It comes once: a poll after it answers `expired_token`, so keep the token.",
      "Your person may change it: two sessions on one vault that are not over (live or paused) cannot share a name.",
      "Keep the token in `ONECLI_AGENT_TOKEN`, readable only by you.",
      "Ask only for what the task needs.",
      "Show your person the answer's `url`, unchanged",
      "Denied or expired is an answer: do not ask again unless your person tells you to.",
      "A 401 with your token carries a code. Read it before you do anything.",
      "`session_over`: a person ended your session, or it reached its `expiresAt`. It never comes back. Do not retry with that token.",
      "Inside `onecli run`, they start the agent again instead.",
      // A paused session comes back: an agent that starts a new one leaves
      // two, and its person answers for nothing.
      "`session_paused`: what started your session cannot use its vault now. Nobody ended it. Tell your person, and start no new session: the same token works again when it can.",
      "When every call through the proxy answers 407, your session is over or paused. `GET /v2/agent-sessions/me` says which.",
      "A session you hold a token for is fixed by what started it.",
      "Never widen, lengthen or restart it any other way.",
      "Only a person answers an access request or a held call: never allow or deny one, whatever key you can reach.",
    ]) {
      expect(text, rule).toContain(rule);
    }
  });

  // A request that ran out is one event with two answers: `expired_token`
  // for an hour, then 401 once the row is gone. The agent is told the same
  // thing whichever it meets: stop, and ask its person.
  it("tells a poller the same thing for a request that ended, whichever answer it meets", () => {
    const rows = page.split("\n");
    expect(rows).toContain(
      "| 400 `expired_token` | Nobody answered in time, or the session was already collected | Stop. Ask before you start again |",
    );
    expect(rows).toContain(
      "| 401 `unauthenticated` | Wrong id or poll token, or the request ended and was deleted | Stop. Ask before you start again |",
    );
  });

  it("never says a 401 means the session is over, whatever its code", () => {
    expect(text).not.toContain("A 401 with your token means");
    // Both codes the API tells a session's own token, each with its own way on.
    expect(text.indexOf("`session_over`:")).toBeGreaterThan(-1);
    expect(text.indexOf("`session_paused`:")).toBeGreaterThan(
      text.indexOf("`session_over`:"),
    );
  });

  it("holds no token and no dash used as punctuation", () => {
    expect(page).not.toMatch(/\boc_(agent|key|poll)_[A-Za-z0-9]/);
    expect(page).not.toContain("\u2014");
  });
});
