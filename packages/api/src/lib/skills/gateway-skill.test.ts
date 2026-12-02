import { describe, expect, it } from "vitest";
import { getGatewaySkill } from "./gateway-skill";

describe("gateway approval guidance", () => {
  it.each([undefined, "claude", "hermes"])(
    "scopes rejection without weakening policy blocks (%s)",
    (agent) => {
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      expect(text.indexOf("`manual_approval_denied`")).toBeLessThan(
        text.indexOf("For other authentication"),
      );
      for (const guidance of [
        "reason=declined",
        "reason=expired",
        "may omit reason",
        "Do not automatically retry or bypass approval",
        "revise the draft without sending",
        "When the user explicitly asks to send or try again, submit a new request",
        "content is unchanged",
        "resend ALL the remaining ones together, in parallel, under a new `X-OneCLI-Batch` id",
        "a resend after requests were declined or expired",
        "requires fresh approval",
        "exact method, URL, and body",
        "Never reuse a previous approval",
        "Do not tell the user to change policy or reconnect",
        "`blocked_by_policy` and `blocked_by_default_policy` are actual policy blocks",
        "Do not retry or circumvent it",
        "`connection_host_mismatch` (421)",
        "`connections[].host` is the real host",
        "Never invent or copy an example hostname",
        "`x-should-retry: false` disables automatic retries",
        "`connection_needs_reconnect` (401)",
        "the request was NOT sent and no approval was requested",
        "Show the user the `connect_url`",
        "`github_org_access_required` (403)",
        "never paste GitHub's own SSO or authorization links",
        "give them the `connect_url`",
        "`access_restricted` means OneCLI already has a credential",
        "do not ask the user to connect the service again",
        "Show the user the `manage_url`",
        "only for a user who wants a different account",
        "`credential_unavailable` means this agent HAS the credential",
        "Do not ask the user to connect or attach anything",
      ])
        expect(text).toContain(guidance);
      expect(text).not.toContain("policy error (403 with a JSON body)");
      // The skill is served to every surface (web chat, terminal, Slack):
      // it must not point at a button only the web chat renders.
      expect(text).not.toContain("Fix Access button");
    },
  );

  it.each([undefined, "claude", "hermes"])(
    "teaches doing what was asked or stopping to ask, for every app (%s)",
    (agent) => {
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      for (const guidance of [
        "## Do What Was Asked, or Stop and Ask",
        "stop after the first failure",
        "offer what you could do instead, and wait for a yes",
        "Never swap in a different change on your own",
        "Before a write the user didn't spell out, say in one line what will change on which record",
        "Don't guess endpoints",
        "Never send a write to a URL you made up",
      ]) {
        expect(text).toContain(guidance);
      }
    },
  );

  it.each([undefined, "claude", "hermes"])(
    "teaches batch headers for many similar writes (%s)",
    (agent) => {
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      for (const guidance of [
        "`X-OneCLI-Batch: <id>`",
        "`X-OneCLI-Batch-Label:",
        "`X-OneCLI-Batch-Total: <how many requests in this group>`",
        "split the list into groups of 25 and say how many cards to expect",
        "Each group of 25 is its own batch: a new id",
        "(2 of 5)",
        "the total counting only that group, never the whole list",
        // A total the agent can't send at once leaves the card waiting on
        // requests that only leave once it is decided.
        "Set a total only when you send that many at once",
        "use ONE bulk call where the API has one, or tag no total",
        "Wait until that group is decided before sending the next",
        "Updating a list of Salesforce records: send ONE bulk update** of up to 200 records",
        "PATCH /services/data/v62.0/composite/sobjects",
        "One record type per call. Each record sets only its own fields",
        // Splitting one task by field set gives the reviewer one approval
        // per call for what is one change.
        "never one call per set of fields",
        "so ONE approval for the whole list",
        "stop if they all failed",
        "the number started must equal the group's size",
        "loop over a file skips its last line",
        "read the records back and confirm each change landed",
        "with the same `X-OneCLI-Batch` headers as their group, so they join its card",
        "Never re-send a denied request unless the user asks",
        "`FirstPublishLocationId`",
        "one request, one approval",
        // Attio has no bulk write: a list sent one by one, each after the
        // last was approved, is a card per record (a customer's 25 clicks).
        "**Attio and HubSpot: send the WHOLE list at once, never one by one.**",
        "`PUT /v2/objects/people/records?matching_attribute=email_addresses`",
        "Never send the next record after the previous one is approved",
        "25 separate cards and 25 clicks",
        "`.../batch/upsert`",
        "on a 429, wait for its `Retry-After`",
      ]) {
        expect(text).toContain(guidance);
      }
      // The old cap split a 20-record task across two cards, and one batch
      // for a whole 105-record list left each card waiting for the rest.
      expect(text).not.toContain("at most 10 at a time");
      expect(text).not.toContain("up to 25 at once");
      // Salesforce takes any fields per record in one collections update.
      // The old rule split one task into a call per field set.
      expect(text).not.toContain("the same fields per call");
    },
  );

  it.each([undefined, "claude", "hermes"])(
    "teaches linking each changed record from a real link (%s)",
    (agent) => {
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      for (const guidance of [
        "## Link What You Changed",
        "link each one in your reply",
        "from the API's own response (GitHub's `html_url`",
        "Salesforce returns no link, only the record id",
        "on the org host the gateway gave you for that connection",
        "Never guess a URL or copy an example hostname",
        "show the id instead",
      ]) {
        expect(text).toContain(guidance);
      }
    },
  );

  it.each([undefined, "claude", "hermes"])(
    "teaches naming fields by their screen label and people by name, never bare ids (%s)",
    (agent) => {
      // Mirrors the supervisor's connections fragment, which points at this
      // skill and must never diverge from it.
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      for (const guidance of [
        "the way the user sees them in the app",
        "a field by the label on its screen",
        "taken from the app's own field metadata",
        "`GET /services/data/vXX.X/sobjects/<Object>/describe`",
        "never its API name",
        "or a guess",
        "a person or record by name",
        "tell them apart by something the user recognizes",
        "never by a bare id",
      ]) {
        expect(text).toContain(guidance);
      }
    },
  );

  it.each([undefined, "claude", "hermes"])(
    "scopes the no-manual-auth rule to the gateway's services and carves out a user-provided website login (%s)",
    (agent) => {
      // Observed live: told "never use manual auth flows" and "you never
      // see credential values", an agent refused a website login the user
      // offered for a browser task. The rule stays for every service the
      // gateway connects; a login the user hands over is named as outside
      // it. API keys and tokens keep the dashboard path. MUTATION-PROOF:
      // restore the unscoped wording or drop the carve-out and this fails.
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      expect(text).toContain(
        "You never see or handle the gateway's credential values directly",
      );
      expect(text).toContain(
        "**Never** use browser extensions, gcloud, or manual auth flows for a service the gateway connects",
      );
      expect(text).toContain(
        "A website login the user hands you for a browser task is not a gateway auth flow",
      );
      // The exception names its path: the open proxy, which injects nothing,
      // so a browser task can never read as a way to pull a gateway credential.
      expect(text).toContain(
        "through the open proxy (the `OPEN_PROXY` variable",
      );
      expect(text).toContain("injects nothing");
      expect(text).toContain("keep it out of your replies and memory");
      expect(text).toContain(
        "prefer a connection when one exists for that service",
      );
      expect(text).toContain(
        "**Never** ask the user for API keys or tokens directly",
      );
    },
  );
});

describe("custom connection proposals", () => {
  it.each([undefined, "claude", "hermes"])(
    "sends a built-in app through request_app_connection, never a custom connection (%s)",
    (agent) => {
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      for (const guidance of [
        "When you have `request_app_connection`, call it first: a custom connection is only for a service it answers `no_builtin_app` for",
        "If `propose_custom_connection` refuses because the service is a built-in app, call `request_app_connection`",
        "Never offer an API key, an API token or a custom connection for a built-in app.",
      ]) {
        expect(text).toContain(guidance);
      }
    },
  );

  it.each([undefined, "claude", "hermes"])(
    "teaches propose_custom_connection and never pasting keys in chat (%s)",
    (agent) => {
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      for (const guidance of [
        "## Connecting a Service With No Built-in App",
        "`propose_custom_connection`",
        "Never guess them",
        "You never see the key",
        "**Never** ask them to paste a key into the chat",
        "one read-only GET",
        'version: "0.11.0"',
      ]) {
        expect(text).toContain(guidance);
      }
    },
  );

  it.each([undefined, "claude", "hermes"])(
    "steers GitHub App connections off the personal paths and names the missing permission (%s)",
    (agent) => {
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      for (const guidance of [
        "`GET /installation/repositories`",
        "`POST /orgs/<org>/repos`",
        "Never use the personal `/user/...` paths",
        'misleading 403 "Rate Limit Exceeded"',
        "`X-Accepted-GitHub-Permissions`",
        '"Repository creation" or "Administration", write',
        "approved by whoever installed it",
      ]) {
        expect(text).toContain(guidance);
      }
    },
  );

  it.each([undefined, "claude", "hermes"])(
    "teaches Bitbucket's API base, credential-free git, and the missing-scope stop (%s)",
    (agent) => {
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      for (const guidance of [
        "`https://api.bitbucket.org/2.0/`",
        "`GET /user/workspaces`",
        "`https://bitbucket.org/<workspace>/<repo>.git` with no credentials in the URL",
        "lack one or more required privilege scopes",
        "`repository:admin` and deleting one `repository:delete`, which OneCLI does not request",
        "Do not retry: tell the user which scope is missing",
      ]) {
        expect(text).toContain(guidance);
      }
    },
  );
});

describe("gateway connect-link guidance", () => {
  it.each([undefined, "claude", "hermes"])(
    "opens the link quoted, only from the gateway, and always shows it (%s)",
    (agent) => {
      const text = getGatewaySkill(agent).replace(/\s+/g, " ");
      for (const guidance of [
        // The link holds `&`: unquoted, bash backgrounds the rest and zsh
        // refuses the `?`, so the browser never opens the full link.
        '`open "<url>"` on macOS, `xdg-open "<url>"` on Linux, `start "" "<url>"` on Windows',
        "Open only a link from the gateway's own answer",
        "you MUST also show it to the user as a bare URL",
        "**Step 1 — Open and show the connect link.**",
      ])
        expect(text).toContain(guidance);
      expect(text).not.toContain("`open <url>`");
      expect(text).not.toContain("Show the user a connect link");
    },
  );
});
