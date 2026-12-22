import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { MAX_REQUEST_BODY_BYTES, REQUEST_BODY_TOO_LARGE } from "./request-body";
import { oldKeyToken } from "../testing/old-key";

// The cap on a request body. What must hold: a body over the cap is
// refused before any route runs, whether or not it says how long it is, a
// body under the cap reaches its route, and a route with a smaller cap of
// its own still gives its own refusal.
//
// The server's app (apps/api-server/src/app.ts) cannot be loaded from this
// package: it needs its own build's session and hooks entry. So the cases
// run the real middleware in front of the real API app, in the server's
// order, and the last block reads the server's source to hold that order.

const ORG_KEY = oldKeyToken("53", "organization");

vi.hoisted(() => {
  process.env.SECRET_ENCRYPTION_KEY = "test-secret";
  process.env.OAUTH_STATE_SECRET = "test-secret";
  // A key is found by its hash, and a hash needs the pepper. A test
  // value, in parts so the file holds no key-shaped literal.
  process.env.CREDENTIAL_PEPPER_SECRET = [
    "unit-credential-pepper",
    "0123456789abcdef",
  ].join("-");
});

const services = vi.hoisted(() => ({
  updateSecret: vi.fn(),
  listSecrets: vi.fn(),
  setOrganizationLogo: vi.fn(),
}));

vi.mock("@onecli/db", async () => {
  const { auditRawAsCreate, mockTransaction } =
    await import("../testing/audit-raw-mock");
  const { mockedOldKeys } = await import("../testing/old-key-mock");
  const auditCreate = async () => ({});
  const mock = {
    Prisma: { PrismaClientKnownRequestError: class extends Error {} },
    db: {
      managingKey: mockedOldKeys([
        {
          key: ORG_KEY,
          userId: "user-1",
          organizationId: "org-1",
          workspaceId: null,
        },
      ]),
      user: {
        findUnique: async () => ({ id: "user-1", email: "admin@example.com" }),
      },
      organizationMember: {
        findUnique: async () => ({
          organizationId: "org-1",
          userId: "user-1",
          role: "owner",
        }),
        findFirst: async () => ({ organizationId: "org-1", userId: "user-1" }),
      },
      workspace: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === "p1"
            ? { id: "p1", organizationId: "org-1", createdByUserId: "user-1" }
            : null,
        findUnique: async () => ({ organizationId: "org-1" }),
      },
      auditLog: { create: auditCreate },
      $executeRaw: auditRawAsCreate(auditCreate),
      $transaction: mockTransaction((): unknown => mock.db),
    },
  };
  return mock;
});

vi.mock("../services/secret-service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/secret-service")>()),
  listSecrets: services.listSecrets,
  updateSecret: services.updateSecret,
}));

vi.mock("../services/organization-logo-service", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../services/organization-logo-service")
  >()),
  setOrganizationLogo: services.setOrganizationLogo,
}));

const ORIGIN = "https://app.example.com";

const AUTH = {
  authorization: `Bearer ${ORG_KEY}`,
  "x-workspace-id": "p1",
};
const JSON_AUTH = { ...AUTH, "content-type": "application/json" };
// The organization's logo takes a signed-in person, never a key.
const SIGNED_IN = { "x-signed-in": "user-1", "x-organization-id": "org-1" };
const URL_BASE = "http://api.test";

// The sizes are written out here, not read from the constant, so a change
// to the constant cannot move the test with it.
const TEN_MB = 10 * 1024 * 1024;

let server: Hono;

/** A JSON body of exactly `bytes` bytes that would rename a secret. */
const secretBody = (bytes: number) => {
  const head = '{"name":"big","pad":"';
  const tail = '"}';
  return head + "a".repeat(bytes - head.length - tail.length) + tail;
};

/** The same text as a stream, sent with no length. */
const streamed = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  const CHUNK = 64 * 1024;
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.length) return controller.close();
      controller.enqueue(bytes.slice(at, at + CHUNK));
      at += CHUNK;
    },
  });
};

const refused = async (res: Response) => {
  expect(res.status).toBe(413);
  expect(await res.json()).toEqual({
    error: { message: REQUEST_BODY_TOO_LARGE, type: "invalid_request_error" },
  });
};

beforeAll(async () => {
  const { createApiApp } = await import("../app");
  const { requestBodyLimit } = await import("./request-body");
  const apiApp = createApiApp(
    {
      getSession: async (request) =>
        request.headers.has("x-signed-in")
          ? { id: "ext-1", email: "admin@example.com" }
          : null,
    },
    {
      hooks: {
        // A stand-in access check, so both editions run one law here:
        // every member has full standing.
        accessCheck: {
          roleOf: async () => "owner",
          canUseVault: async () => true,
          anotherOwnerOf: async () => null,
          seesOrgRules: async () => false,
        },
        // No plan limits: they are not this suite's.
        resourceHooks: {
          beforeStartAgentSession: async () => {},
          beforeCreateSecret: async () => {},
          beforeCreateWorkspace: async () => {},
          workspaceLimit: async () => ({
            current: 0,
            limit: Infinity,
            plan: "enterprise",
          }),
        },
      },
    },
  );
  // The server's order: CORS, the cap, then every route.
  server = new Hono();
  server.use("*", cors({ origin: [ORIGIN], credentials: true }));
  server.use("*", requestBodyLimit);
  server.route("/", apiApp);
  server.post("/beside-the-api", (c) => c.json({ ok: true }));
}, 60_000);

beforeEach(() => {
  vi.clearAllMocks();
  services.updateSecret.mockResolvedValue(undefined);
  services.listSecrets.mockResolvedValue([]);
});

describe("the cap on a request body", () => {
  it("the limit is 10 MB, and the message names it and nothing else", () => {
    expect(MAX_REQUEST_BODY_BYTES).toBe(TEN_MB);
    expect(REQUEST_BODY_TOO_LARGE).toBe(
      "The request body is too large. The limit is 10 MB.",
    );
  });

  it("refuses a body over the cap that says its length, before the route", async () => {
    const body = secretBody(TEN_MB + 1);
    const res = await server.request("/v1/secrets/s1", {
      method: "PATCH",
      headers: { ...JSON_AUTH, "content-length": String(body.length) },
      body,
    });
    await refused(res);
    expect(services.updateSecret).not.toHaveBeenCalled();
  });

  it("refuses the same body sent in chunks with no length", async () => {
    const req = new Request(`${URL_BASE}/v1/secrets/s1`, {
      method: "PATCH",
      headers: JSON_AUTH,
      body: streamed(secretBody(TEN_MB + 1)),
      duplex: "half",
    } as RequestInit);
    expect(req.headers.has("content-length")).toBe(false);
    await refused(await server.request(req));
    expect(services.updateSecret).not.toHaveBeenCalled();
  });

  it("a body of exactly the cap reaches its route, either way of sending", async () => {
    const body = secretBody(TEN_MB);
    const withLength = await server.request("/v1/secrets/s1", {
      method: "PATCH",
      headers: { ...JSON_AUTH, "content-length": String(body.length) },
      body,
    });
    expect(withLength.status).toBe(200);
    expect(services.updateSecret).toHaveBeenCalledTimes(1);
    const inChunks = await server.request(
      new Request(`${URL_BASE}/v1/secrets/s1`, {
        method: "PATCH",
        headers: JSON_AUTH,
        body: streamed(body),
        duplex: "half",
      } as RequestInit),
    );
    expect(inChunks.status).toBe(200);
    expect(services.updateSecret).toHaveBeenCalledTimes(2);
  });

  it("covers a path outside the API's own, and one no route owns", async () => {
    const body = secretBody(TEN_MB + 1);
    for (const path of ["/beside-the-api", "/v2/agent-sessions", "/nowhere"]) {
      const res = await server.request(path, {
        method: "POST",
        headers: { ...JSON_AUTH, "content-length": String(body.length) },
        body,
      });
      await refused(res);
    }
    expect(services.updateSecret).not.toHaveBeenCalled();
  });

  it("a request with no body is not touched", async () => {
    const res = await server.request("/v1/secrets", { headers: AUTH });
    expect(res.status).toBe(200);
    const none = await server.request("/v1/nothing-here");
    expect(none.status).toBe(404);
  });

  it("the largest field a route takes fits under the cap", () => {
    // The longest text any body schema allows: 512,000 characters. At its
    // worst each one is six bytes of JSON.
    const LONGEST_FIELD_CHARS = 512_000;
    const worst = JSON.stringify({ x: "\u0001".repeat(LONGEST_FIELD_CHARS) });
    expect(worst.length).toBeGreaterThan(LONGEST_FIELD_CHARS * 6);
    expect(worst.length).toBeLessThan(TEN_MB / 3);
    expect(worst.length).toBeLessThan(MAX_REQUEST_BODY_BYTES / 3);
  });

  it("a route with a smaller cap of its own still gives its own refusal", async () => {
    const image = new Uint8Array(1024 * 1024 + 1);
    const res = await server.request("/v2/org/logo", {
      method: "PUT",
      headers: {
        ...SIGNED_IN,
        "content-type": "image/png",
        "content-length": String(image.length),
      },
      body: image,
    });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).toBe("Use an image of at most 1 MB.");
    expect(body.error.message).not.toBe(REQUEST_BODY_TOO_LARGE);
    expect(services.setOrganizationLogo).not.toHaveBeenCalled();
  });

  it("a browser can read the refusal: it carries the CORS headers", async () => {
    const body = secretBody(TEN_MB + 1);
    const res = await server.request("/v1/secrets/s1", {
      method: "PATCH",
      headers: {
        ...JSON_AUTH,
        origin: ORIGIN,
        "content-length": String(body.length),
      },
      body,
    });
    expect(res.status).toBe(413);
    expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN);
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
  });
});

// The cases above prove the middleware. These prove the server mounts it,
// once, and where: read from its source, because loading it needs its own
// build.
describe("the server mounts the cap in front of every route", () => {
  const source = readFileSync(
    fileURLToPath(
      new URL("../../../../apps/api-server/src/app.ts", import.meta.url),
    ),
    "utf8",
  );
  const MOUNT = 'app.use("*", requestBodyLimit);';
  const at = (text: string) => {
    const index = source.indexOf(text);
    expect(index, `not in the server's source: ${text}`).toBeGreaterThan(-1);
    return index;
  };

  it("mounts it once, on every path", () => {
    expect(source.split(MOUNT).length - 1).toBe(1);
    expect(source).toMatch(
      /import \{ requestBodyLimit \} from "@onecli\/api\/lib\/request-body";/,
    );
  });

  it("after CORS and the request log", () => {
    expect(at("    cors({")).toBeLessThan(at(MOUNT));
    expect(at('app.use("*", requestLogger);')).toBeLessThan(at(MOUNT));
  });

  it("before everything that can read a body", () => {
    // Every route and handler the server registers, by its first words.
    const readers = [
      'app.route("/", apiApp);',
      "mountApps(app);",
      'app.on(["GET", "POST"], `${BETTER_AUTH_BASE_PATH}/*`',
      "app.notFound(",
      'app.all("/api/*"',
    ];
    for (const reader of readers) expect(at(MOUNT)).toBeLessThan(at(reader));
    // And no other: a new one must be placed, and listed here.
    const registered = source.match(
      /\b(app\.(route|on|all|get|post|put|patch|delete|notFound)|mountApps)\(/g,
    );
    expect(registered).toHaveLength(readers.length);
  });
});
