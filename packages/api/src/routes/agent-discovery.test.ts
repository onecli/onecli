import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Hono } from "hono";
import type { ApiEnv } from "../types";
import { errorBodySchema } from "../lib/openapi/errors";

// `auth.md`, its RFC 9728 metadata and the 401 headers that point to them,
// through the real `createApiApp`: what an agent with no credential sees.

const API = "https://api.example.test";
const APP = "https://app.example.test";

vi.hoisted(() => {
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
  process.env.OAUTH_STATE_SECRET = "test-secret";
  process.env.API_URL = "https://api.example.test";
  process.env.APP_URL = "https://app.example.test";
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
      managingKey: { findUnique: none, findFirst: none },
      user: { findUnique: none },
      organizationMember: { findFirst: none },
      workspace: { findFirst: none, findUnique: none },
    },
  };
});

let app: Hono<ApiEnv>;

beforeAll(async () => {
  const { createApiApp } = await import("../app");
  app = createApiApp({ getSession: async () => null }, { version: "9.9.9" });
}, 30_000);

const PRM_URL = `${API}/.well-known/oauth-protected-resource`;
const WWW_AUTHENTICATE = `Bearer realm="OneCLI", resource_metadata="${PRM_URL}"`;
const LINK = `<${API}/auth.md>; rel="help"`;

describe("GET /auth.md", () => {
  it("answers with no credential, as markdown, reading nothing stored", async () => {
    lookups.count = 0;
    const res = await app.request("/auth.md");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8",
    );
    const text = await res.text();
    expect(text.startsWith("# auth.md")).toBe(true);
    expect(lookups.count).toBe(0);
  });

  it("names this instance's own addresses, never the request's Host", async () => {
    const res = await app.request("/auth.md", {
      headers: { Host: "evil.example.test", "X-Forwarded-Host": "evil.test" },
    });
    const text = await res.text();
    expect(text).toContain(`POST ${API}/v2/signups`);
    expect(text).toContain(`${APP}/claim`);
    expect(text).toContain(WWW_AUTHENTICATE);
    expect(text).not.toContain("evil");
  });

  it("names only calls the API serves", async () => {
    const text = await (await app.request("/auth.md")).text();
    for (const path of [
      "/v2/signups",
      "/v2/signups/me/key",
      "/v2/agent-sessions",
      "/v2/agent-sessions/me",
      "/v2/skill",
      "/v1/gateway/ca",
    ]) {
      expect(text).toContain(path);
    }
  });

  it("says plainly what OneCLI does not support yet", async () => {
    const text = await (await app.request("/auth.md")).text();
    expect(text).toContain("## Not supported yet");
    for (const kind of ["identity_assertion", "service_auth", "anonymous"]) {
      expect(text).toContain(`\`${kind}\``);
    }
    expect(text).toContain("There is no anonymous access to them.");
  });

  it("holds no token and no long opaque string", async () => {
    const text = await (await app.request("/auth.md")).text();
    expect(text).not.toMatch(/\boc_(agent|key|connect)_[A-Za-z0-9]/);
    // The metadata's well-known name is the one long word it may hold.
    const rest = text.replaceAll("oauth-protected-resource", "");
    expect(rest).not.toMatch(/[A-Za-z0-9_-]{24,}/);
  });
});

describe("GET /.well-known/oauth-protected-resource", () => {
  it("is RFC 9728 metadata for this API, pointing to auth.md", async () => {
    lookups.count = 0;
    const res = await app.request("/.well-known/oauth-protected-resource");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual({
      resource: API,
      resource_name: "OneCLI",
      resource_documentation: `${API}/auth.md`,
      bearer_methods_supported: ["header"],
    });
    expect(lookups.count).toBe(0);
  });
});

// Pages that named these calls live on in searches and caches. An assistant
// read one, got a bare 404, and told its person our docs were ahead of our
// deployment.
describe("a call that is gone", () => {
  it.each([
    ["POST", "/v2/agent-session-requests"],
    ["GET", "/v2/agent-session-requests"],
    ["POST", "/v2/agent-session-requests/some-id/token"],
    ["POST", "/v2/agent-signups"],
    ["POST", "/v2/agent-signups/some-id/token"],
  ])("%s %s answers 410 and names auth.md", async (method, path) => {
    lookups.count = 0;
    const res = await app.request(path, { method });
    expect(res.status).toBe(410);
    const { error } = errorBodySchema.parse(await res.json());
    expect(error.code).toBe("gone");
    expect(error.docUrl).toBe(`${API}/auth.md`);
    expect(error.message).toBe(
      `This call was removed, and the page that named it is old. Fetch ${API}/auth.md for how an agent gets a session now.`,
    );
    expect(lookups.count).toBe(0);
  });

  it("takes no path beside it", async () => {
    for (const path of ["/v2/agent-signups-x", "/v2/agent-session"]) {
      expect((await app.request(path)).status, path).toBe(404);
    }
    expect((await app.request("/v2/agent-sessions")).status).toBe(401);
  });

  it("is in no document of the API", async () => {
    const { REMOVED_V2_PATHS } = await import("../lib/openapi/removed");
    const { default: spec } = await import("../../openapi/v2.json");
    for (const gone of REMOVED_V2_PATHS) {
      const named = Object.keys(spec.paths).filter((path) =>
        path.startsWith(`/v2${gone}`),
      );
      expect(named).toEqual([]);
    }
  });
});

describe("a 401", () => {
  it("on /v2 names the metadata and auth.md, in headers and body", async () => {
    const res = await app.request("/v2/vaults");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(WWW_AUTHENTICATE);
    expect(res.headers.get("link")).toBe(LINK);
    const body = errorBodySchema.parse(await res.json());
    expect(body.error.code).toBe("unauthenticated");
    expect(body.error.docUrl).toBe(`${API}/auth.md`);
  });

  it("reads the same for no credential and a wrong one", async () => {
    const none = await app.request("/v2/agent-sessions/me");
    const wrong = await app.request("/v2/agent-sessions/me", {
      headers: { Authorization: "Bearer not-a-credential" },
    });
    expect(none.status).toBe(401);
    expect(wrong.status).toBe(401);
    for (const header of ["www-authenticate", "link"]) {
      expect(wrong.headers.get(header)).toBe(none.headers.get(header));
    }
    const a = errorBodySchema.parse(await none.json()).error;
    const b = errorBodySchema.parse(await wrong.json()).error;
    expect({ ...b, requestId: null }).toEqual({ ...a, requestId: null });
    expect(a.message).toBe("Invalid API key or token.");
  });

  it("on /v1 carries the same headers", async () => {
    const res = await app.request("/v1/vaults");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(WWW_AUTHENTICATE);
    expect(res.headers.get("link")).toBe(LINK);
  });

  it("is the only answer that does", async () => {
    const ok = await app.request("/v2/health");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("www-authenticate")).toBeNull();
    const missing = await app.request("/v2/no-such-route");
    expect(missing.status).toBe(404);
    expect(missing.headers.get("www-authenticate")).toBeNull();
    const body = errorBodySchema.parse(await missing.json());
    // Not `auth.md`: a wrong path says nothing about the caller's sign-in.
    expect(body.error.docUrl).toBe("https://onecli.sh/docs/llms.txt");
  });

  it("leaves a route's own WWW-Authenticate as it is", async () => {
    const { Hono } = await import("hono");
    const { authDiscoveryHeaders } = await import("./agent-discovery");
    const own = new Hono<ApiEnv>();
    own.use("*", authDiscoveryHeaders);
    own.get("/scoped", (c) =>
      c.body(null, 401, { "WWW-Authenticate": 'Bearer realm="elsewhere"' }),
    );
    const res = await own.request("/scoped");
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer realm="elsewhere"',
    );
    expect(res.headers.get("link")).toBeNull();
  });
});
