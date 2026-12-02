import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import {
  createRequestLogger,
  forwardToApi,
  recordRequestOrg,
  requestClient,
  type RequestLine,
} from "./request-log";

const ORG = "org-1";

// The inner API app stands in for `createApiApp`: a middleware records the
// organization the way `auth()` does, keyed by the request it saw.
const makeServer = () => {
  const lines: RequestLine[] = [];
  const api = new Hono();
  api.use(
    "/v1/agents",
    createMiddleware(async (c, next) => {
      recordRequestOrg(c.req.raw, ORG);
      await next();
    }),
  );
  api.get("/v1/agents", (c) => c.json([]));
  api.get("/v1/health", (c) => c.json({ ok: true }));
  api.get("/v2/health", (c) => c.json({ ok: true }));
  api.get("/v2/vaults", (c) => c.json({ data: [] }));

  const app = new Hono();
  app.use(
    "*",
    createRequestLogger((line) => {
      lines.push(line);
    }),
  );
  app.route("/", api);
  app.all("/api/*", (c) => forwardToApi(c, api));
  return { app, lines };
};

describe("request log: organization", () => {
  it("a /v1 line carries the organization", async () => {
    const { app, lines } = makeServer();
    const res = await app.request("/v1/agents");
    expect(res.status).toBe(200);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      method: "GET",
      path: "/v1/agents",
      status: 200,
      orgId: ORG,
    });
  });

  it("an /api line carries the organization too", async () => {
    const { app, lines } = makeServer();
    const res = await app.request("/api/agents");
    expect(res.status).toBe(200);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ path: "/api/agents", orgId: ORG });
  });

  it("an unauthenticated line has no organization", async () => {
    const { app, lines } = makeServer();
    await app.request("/v1/nothing");
    expect(lines[0]?.orgId).toBeUndefined();
  });

  it("/v1/health is skipped and X-Request-Id is still set", async () => {
    const { app, lines } = makeServer();
    const res = await app.request("/v1/health");
    expect(res.status).toBe(200);
    expect(lines).toHaveLength(0);
    expect(res.headers.get("X-Request-Id")).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("/v2/health is skipped too", async () => {
    const { app, lines } = makeServer();
    const res = await app.request("/v2/health");
    expect(res.status).toBe(200);
    expect(lines).toHaveLength(0);
  });

  it("any other /v2 path still writes a line", async () => {
    const { app, lines } = makeServer();
    await app.request("/v2/vaults");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ path: "/v2/vaults", status: 200 });
  });

  it("the X-Request-Id header matches the logged requestId", async () => {
    const { app, lines } = makeServer();
    const res = await app.request("/v1/agents");
    expect(res.headers.get("X-Request-Id")).toBe(lines[0]?.requestId);
  });

  it("the client fields reach the line", async () => {
    const { app, lines } = makeServer();
    await app.request("/api/agents", { headers: { "user-agent": "node" } });
    expect(lines[0]).toMatchObject({ client: "node-client", orgId: ORG });
  });
});

const client = (headers: Record<string, string>) =>
  requestClient(new Headers(headers));

describe("request log: client", () => {
  it("reads OneCLI-Client first", () => {
    expect(
      client({
        "OneCLI-Client": "onecli-cli/2.12.0",
        "user-agent": "Go-http-client/1.1",
      }),
    ).toEqual({ client: "onecli-cli", clientVersion: "2.12.0" });
  });

  it("tags Go's default User-Agent as go-client", () => {
    expect(client({ "user-agent": "Go-http-client/1.1" })).toEqual({
      client: "go-client",
      clientVersion: "1.1",
    });
    expect(client({ "user-agent": "Go-http-client/2.0" }).client).toBe(
      "go-client",
    );
  });

  it("tags Node's default User-Agent as node-client", () => {
    expect(client({ "user-agent": "node" })).toEqual({
      client: "node-client",
    });
  });

  it("strips a User-Agent after the first space", () => {
    expect(
      client({ "user-agent": "curl/8.7.1 (x86_64-apple-darwin) extra" }),
    ).toEqual({ client: "curl", clientVersion: "8.7.1" });
  });

  it("cuts a User-Agent to 100 characters before checking it", () => {
    const long = `tool/${"1".repeat(200)}`;
    expect(client({ "user-agent": long })).toEqual({
      client: "tool",
      clientVersion: "1".repeat(95),
    });
  });

  it("has no client fields without either header", () => {
    expect(client({})).toEqual({});
  });

  describe("injection guard", () => {
    it("drops an OneCLI-Client with a newline", () => {
      // A Headers object refuses a raw newline, so hand the check the raw
      // value the way a looser parser could.
      const raw = (value: string): Pick<Headers, "get"> => ({
        get: (name) => (name === "OneCLI-Client" ? value : null),
      });
      expect(requestClient(raw("cli/1.0\norgId=evil"))).toEqual({});
      expect(requestClient(raw("cli/1.0\r\nx"))).toEqual({});
    });

    it("drops an encoded newline", () => {
      expect(client({ "OneCLI-Client": "cli/1.0%0aorgId=evil" })).toEqual({});
    });

    it("drops an OneCLI-Client with a space", () => {
      expect(client({ "OneCLI-Client": "onecli-cli/2.12.0 extra" })).toEqual(
        {},
      );
    });

    it("drops an OneCLI-Client of 101 characters", () => {
      expect(client({ "OneCLI-Client": `a/${"1".repeat(99)}` })).toEqual({});
      expect(
        client({ "OneCLI-Client": `a/${"1".repeat(98)}` }).clientVersion,
      ).toBe("1".repeat(98));
    });

    it("drops a User-Agent with characters outside the allowed set", () => {
      expect(client({ "user-agent": 'x/1";{"orgId":"evil"}' })).toEqual({});
    });

    it("never logs a newline that reaches the check", () => {
      const headers = new Headers();
      // A Headers object normalises away raw CR/LF, so test the check itself
      // through a stand-in that returns the raw value.
      const raw = {
        get: (name: string) =>
          name.toLowerCase() === "onecli-client" ? "cli/1.0\nx" : null,
      };
      expect(requestClient(Object.assign(headers, raw))).toEqual({});
    });
  });
});
