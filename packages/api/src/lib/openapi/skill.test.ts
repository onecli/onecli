import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../../types";
import { AGENT_SKILL } from "../skills/agent-skill";

// `GET /v2/skill` through the real `createApiApp`: the page an agent reads
// before it has any credential.

vi.hoisted(() => {
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
  process.env.OAUTH_STATE_SECRET = "test-secret";
});

const lookups = vi.hoisted(() => ({ count: 0 }));

vi.mock("@onecli/db", () => {
  const none = async () => {
    lookups.count += 1;
    return null;
  };
  return {
    Prisma: {},
    db: {
      apiKey: { findUnique: none },
      user: { findUnique: none },
      organizationMember: { findFirst: none },
      workspace: { findFirst: none, findUnique: none },
    },
  };
});

let app: Hono<ApiEnv>;

beforeAll(async () => {
  const { createApiApp } = await import("../../app");
  app = createApiApp({ getSession: async () => null }, { version: "9.9.9" });
}, 30_000);

/** The commands an agent runs, each with its own credential. */
const AGENT_COMMANDS = [
  "login",
  "vaults",
  "tokens",
  "agents",
  "connect",
  "status",
  "items",
  "check",
  "request",
  "exec",
  "attach",
  "disconnect",
];

const lines = AGENT_SKILL.split("\n");

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** Every `METHOD /v2/...` call the checked-in OpenAPI document declares. */
const declaredCalls = (): Set<string> => {
  const doc: unknown = JSON.parse(
    readFileSync(
      resolve(import.meta.dirname, "../../../openapi/v2.json"),
      "utf8",
    ),
  );
  const paths = isRecord(doc) ? doc.paths : undefined;
  if (!isRecord(paths)) throw new Error("no paths in the document");
  const out = new Set<string>();
  for (const [path, operations] of Object.entries(paths)) {
    if (!isRecord(operations)) continue;
    for (const method of Object.keys(operations)) {
      out.add(`${method.toUpperCase()} ${path}`);
    }
  }
  return out;
};

/**
 * Every API call the page names, as `METHOD /v2/...`. A call written with
 * no method before it (the `curl` line) is a GET.
 */
const namedCalls = (): string[] => {
  const text = lines.map((l) => l.trim()).join(" ");
  const found = text.matchAll(
    /(?:\b(GET|POST|PUT|PATCH|DELETE) )?https:\/\/api\.onecli\.sh(\/v2\/[^\s`]*)/g,
  );
  return [...found].map((m) => `${m[1] ?? "GET"} ${m[2]}`);
};

/**
 * Calls the page names that the API does not serve yet. Each is built
 * elsewhere and leaves this list when it lands. The list must be empty
 * before the page is published to agents.
 */
const PENDING: string[] = [];

describe("GET /v2/skill", () => {
  it("answers with no credential, as markdown", async () => {
    lookups.count = 0;
    const res = await app.request("/v2/skill");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8",
    );
    expect(await res.text()).toBe(AGENT_SKILL);
    expect(lookups.count).toBe(0);
  });

  it("gives every caller the same text", async () => {
    const plain = await (await app.request("/v2/skill")).text();
    const callers: { path: string; headers: Record<string, string> }[] = [
      { path: "/v2/skill", headers: { Authorization: "Bearer not-a-key" } },
      { path: "/v2/skill?agent_framework=hermes", headers: {} },
      { path: "/v2/skill?organization=acme&host=example.com", headers: {} },
      {
        path: "/v2/skill",
        headers: { Host: "elsewhere.example", "X-Forwarded-Host": "acme.test" },
      },
    ];
    for (const { path, headers } of callers) {
      const res = await app.request(path, { headers });
      expect(res.status).toBe(200);
      expect(await res.text()).toBe(plain);
    }
  });

  it("is declared with no credential and no input", () => {
    const doc: unknown = JSON.parse(
      readFileSync(
        resolve(import.meta.dirname, "../../../openapi/v2.json"),
        "utf8",
      ),
    );
    expect(doc).toMatchObject({
      paths: {
        "/v2/skill": {
          get: {
            security: [],
            responses: { 200: { content: { "text/markdown": {} } } },
          },
        },
      },
    });
    expect(doc).not.toMatchObject({
      paths: { "/v2/skill": { get: { parameters: expect.anything() } } },
    });
  });
});

describe("the calls the page names", () => {
  it("finds each call in the page", () => {
    expect(namedCalls().sort()).toEqual([
      "GET /v2/agents/me",
      "GET /v2/agents/me/items",
      "POST /v2/agent-signups",
      "POST /v2/agent-signups/{id}/token",
      "POST /v2/agents/me/check",
    ]);
  });

  it("are all served by the API, but for the ones listed as pending", () => {
    const declared = declaredCalls();
    const missing = namedCalls().filter(
      (call) => !declared.has(call) && !PENDING.includes(call),
    );
    expect(missing).toEqual([]);
  });

  it("lists as pending only a call that is named and not served yet", () => {
    const declared = declaredCalls();
    const named = namedCalls();
    for (const call of PENDING) {
      expect(named, call).toContain(call);
      expect(declared.has(call), call).toBe(false);
    }
  });
});

describe("the skill page", () => {
  it("is the page that was agreed", () => {
    expect(AGENT_SKILL).toMatchSnapshot();
  });

  it("stays under 150 lines, none of them long", () => {
    expect(lines.length).toBeGreaterThan(40);
    expect(lines.length).toBeLessThan(150);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(100);
  });

  it("names every command an agent runs", () => {
    for (const command of AGENT_COMMANDS) {
      expect(AGENT_SKILL, command).toMatch(
        new RegExp(`\`onecli ${command}[ \`]`),
      );
    }
  });

  it("distinguishes management login from each agent's own connection", () => {
    expect(AGENT_SKILL).toContain("## You manage other agents");
    expect(AGENT_SKILL).toContain("`onecli connect --vault <vault-id>`");
    expect(AGENT_SKILL).toContain("**A manager never connects itself.**");
    expect(AGENT_SKILL).toContain("`onecli demo start`");
    // Logging in is never a reason to connect the manager's own place.
    expect(AGENT_SKILL).not.toContain("You already ran `onecli login`");
    expect(AGENT_SKILL).toContain("`onecli connect` with no token");
    expect(AGENT_SKILL).not.toContain("onecli signup");
    expect(AGENT_SKILL).toContain("never your management API key");
    expect(AGENT_SKILL).toContain("`onecli agents list --mine`");
    // The CLI 3.4 names: `manager …` only warns, and goes in CLI 4.0.
    expect(AGENT_SKILL).not.toContain("onecli manager");
    expect(AGENT_SKILL).toContain("These need onecli 3.4 or later.");
    // An agent cannot answer the CLI's question before a disconnect.
    expect(AGENT_SKILL).toContain(
      "`onecli agents disconnect <agent-id> --yes`",
    );
    expect(AGENT_SKILL).toContain("inside the fork with a new one-use token");
    expect(AGENT_SKILL).toContain("expires after 15 minutes");
  });

  it("says how to tell you are connected, with and without the CLI", () => {
    expect(AGENT_SKILL).toContain("`onecli status`");
    expect(AGENT_SKILL).toContain("/v2/agents/me");
  });

  it("gives the connect script's address on the API", () => {
    expect(AGENT_SKILL).toContain(
      "`curl -fsSL https://api.onecli.sh/v1/install/connect | sh -s -- <connect-token>`",
    );
    expect(AGENT_SKILL).not.toContain("//onecli.sh/connect");
  });

  it("does not promise the three ways of calling give the same result", () => {
    expect(lines).toContain("Send the call through the gateway. Three ways:");
    expect(AGENT_SKILL).not.toContain("same result");
  });

  it("gives the address form on the gateway's own name, under /r/", () => {
    expect(AGENT_SKILL).toContain(
      "`https://gateway.onecli.sh/r/<host>/<path>`",
    );
    const hosts = [...AGENT_SKILL.matchAll(/https?:\/\/([^/\s`"<>)]+)/g)].map(
      (m) => m[1],
    );
    expect(hosts.filter((host) => host?.startsWith("gw."))).toEqual([]);
  });

  it("says the address form works only for a host with an item", () => {
    const form = lines.findIndex((l) => l.includes("**The address form.**"));
    expect(form).toBeGreaterThan(-1);
    const part = lines
      .slice(form, form + 5)
      .map((l) => l.trim())
      .join(" ");
    expect(part).toContain(
      "It works only for a host your vault has an item for.",
    );
  });

  it("says a credential over plain http is refused as unauthenticated", () => {
    const at = lines.findIndex((l) => l.includes("**`unauthenticated`:**"));
    expect(at).toBeGreaterThan(-1);
    const part = lines.slice(at, at + 2).join(" ");
    expect(part).toContain("over plain http (`use_tls`)");
    expect(part).toContain("`https://` address");
  });

  it("says a held call waits up to 3 minutes and must not be retried", () => {
    const held = lines.findIndex((l) => l.includes("`needs_approval`: the"));
    expect(held).toBeGreaterThan(-1);
    const part = lines
      .slice(held, held + 5)
      .map((l) => l.trim())
      .join(" ");
    expect(part).toContain("up to 3 minutes");
    expect(part).toContain("Do not retry");
    expect(part).toContain("the call was not sent");
  });

  it("gives the one line to remember", () => {
    expect(lines).toContain("> API calls with credentials go through OneCLI.");
  });

  it("holds no token and no long opaque string", () => {
    expect(AGENT_SKILL).not.toMatch(/\b(aoc|oc)_[A-Za-z0-9_]+/);
    expect(AGENT_SKILL).not.toMatch(/[A-Za-z0-9_-]{24,}/);
    expect(AGENT_SKILL).not.toMatch(/Bearer (?!\$ONECLI_AGENT_CREDENTIAL)/);
  });

  it("names no host but OneCLI's", () => {
    const hosts = [...AGENT_SKILL.matchAll(/https?:\/\/([^/\s`"<>)]+)/g)].map(
      (m) => m[1],
    );
    expect(hosts.length).toBeGreaterThanOrEqual(6);
    for (const host of hosts) {
      expect(host === "onecli.sh" || host?.endsWith(".onecli.sh"), host).toBe(
        true,
      );
    }
    // A bare host with no scheme is caught too.
    const bare = [...AGENT_SKILL.matchAll(/\b[a-z0-9-]+(\.[a-z0-9-]+)+\b/g)]
      .map((m) => m[0])
      .filter((word) => /\.(com|net|org|io|dev|ai|app|co)$/.test(word));
    expect(bare).toEqual([]);
  });
});
