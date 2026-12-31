import { describe, expect, it } from "vitest";
import { HOSTED_API_ORIGIN } from "@/lib/screens/onboarding/connect-prompt";
import { SANDBOXES, type Sandbox } from "../sandboxes";
import { apiSentence, sandboxPrompt } from "./sandbox-prompts";

const sandbox = (id: string): Sandbox => {
  const found = SANDBOXES.find((s) => s.id === id);
  if (!found) throw new Error(`no sandbox ${id}`);
  return found;
};

describe("apiSentence", () => {
  it("says nothing of the hosted API, the CLI's default", () => {
    expect(apiSentence(HOSTED_API_ORIGIN)).toBe("");
  });

  it("names a self-host's API", () => {
    expect(apiSentence("https://onecli.acme.dev")).toBe(
      " My OneCLI API is at https://onecli.acme.dev.",
    );
  });

  it("is null for an address a prompt cannot carry", () => {
    expect(apiSentence("not a url")).toBeNull();
  });
});

describe("sandboxPrompt", () => {
  it("sends a coding agent to the provider's terminal section", () => {
    expect(
      sandboxPrompt({
        sandbox: sandbox("e2b"),
        starter: "agent",
        vault: "engineering",
        services: null,
        apiOrigin: HOSTED_API_ORIGIN,
      }),
    ).toBe(
      'Use curl to read https://onecli.sh/docs/guides/sandboxes/e2b.md, then follow "From a terminal" to connect an E2B sandbox to OneCLI for me.\nVault: engineering. Services: all.',
    );
  });

  it("for a server: its code, the key's place, and never to ask for it", () => {
    expect(
      sandboxPrompt({
        sandbox: sandbox("e2b"),
        starter: "server",
        vault: "engineering",
        services: ["github", "stripe"],
        apiOrigin: "https://onecli.acme.dev",
      }),
    ).toBe(
      'Use curl to read https://onecli.sh/docs/guides/sandboxes/e2b.md, then follow "From your code" so my code creates each E2B sandbox with its own OneCLI session.\nVault: engineering. Services: github, stripe. It runs on a server or in CI, with its auth key in ONECLI_AUTH_KEY. Never ask me for the key. My OneCLI API is at https://onecli.acme.dev.',
    );
  });

  it("has no terminal prompt for Modal, which starts only from code", () => {
    expect(
      sandboxPrompt({
        sandbox: sandbox("modal"),
        starter: "agent",
        vault: "engineering",
        services: null,
        apiOrigin: HOSTED_API_ORIGIN,
      }),
    ).toBeNull();
  });

  it("Docker from a terminal: a session and docker exec", () => {
    expect(
      sandboxPrompt({
        sandbox: sandbox("docker"),
        starter: "agent",
        vault: "engineering",
        services: null,
        apiOrigin: HOSTED_API_ORIGIN,
      }),
    ).toMatch(
      /^Use curl to read https:\/\/onecli\.sh\/docs\/guides\/servers-and-ci\.md, then follow "Start a session" and "Docker" to connect a Docker container to OneCLI for me\./,
    );
  });

  it("Docker from code: the SDK, as for any other provider", () => {
    expect(
      sandboxPrompt({
        sandbox: sandbox("docker"),
        starter: "server",
        vault: "engineering",
        services: null,
        apiOrigin: HOSTED_API_ORIGIN,
      }),
    ).toMatch(
      /^Use curl to read https:\/\/onecli\.sh\/docs\/guides\/sandboxes\.md, then follow "How it works" and "Any other provider" so my code creates each Docker container with its own OneCLI session\./,
    );
  });

  it("is null when the API's address cannot be carried", () => {
    expect(
      sandboxPrompt({
        sandbox: sandbox("e2b"),
        starter: "agent",
        vault: "engineering",
        services: null,
        apiOrigin: "not a url",
      }),
    ).toBeNull();
  });

  it("every sandbox names a docs page under the docs site", () => {
    for (const each of SANDBOXES) {
      for (const section of [each.terminal, each.code]) {
        if (!section) continue;
        expect(section.page).toMatch(/^guides\/[a-z0-9/-]+$/);
        expect(section.follow).toMatch(/^".+"( and ".+")?$/);
      }
    }
  });
});

/**
 * The docs pages a prompt sends an agent to, and the headings on each, as
 * the live docs had them on 16 Dec 2026. A prompt that
 * quotes a heading not here fails at once. A docs change that renames one
 * changes this list too.
 */
const DOCS_HEADINGS: Readonly<Record<string, readonly string[]>> = {
  "guides/sandboxes": ["How it works", "Any other provider", "From a terminal"],
  "guides/sandboxes/e2b": ["From a terminal", "From your code"],
  "guides/sandboxes/daytona": ["From a terminal", "From your code"],
  "guides/sandboxes/modal": ["From your code"],
  "guides/sandboxes/vercel-sandbox": ["From a terminal", "From your code"],
  "guides/sandboxes/boat": ["From a terminal", "From your code"],
  "guides/servers-and-ci": ["Start a session", "Docker"],
};

/** The headings a section quotes: `"A" and "B"` is A and B. */
const quoted = (follow: string): string[] =>
  [...follow.matchAll(/"([^"]+)"/g)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );

describe("the docs a prompt sends an agent to", () => {
  it("every page and heading a sandbox quotes is one the docs have", () => {
    for (const each of SANDBOXES) {
      for (const section of [each.terminal, each.code]) {
        if (!section) continue;
        const headings = DOCS_HEADINGS[section.page];
        expect(headings, `${each.id}: ${section.page}`).toBeDefined();
        for (const heading of quoted(section.follow))
          expect(headings, `${each.id}: ${section.page}`).toContain(heading);
      }
    }
  });
});
