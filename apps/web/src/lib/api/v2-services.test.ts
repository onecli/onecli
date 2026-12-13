import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";
import {
  createServiceBodySchema,
  serviceSchema,
  permissionsSchema,
  putPermissionsBodySchema,
  replaceValueBodySchema,
  updateServiceBodySchema,
} from "@onecli/api/lib/openapi/services";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const {
  create,
  destroy,
  get,
  list,
  listDeleted,
  move,
  permissions,
  putPermissions,
  remove,
  renameService,
  replaceValue,
  restore,
  setPlainHttp,
} = await import("./v2-services");
const { V2ApiError } = await import("./v2-client");

const SERVICE = {
  id: "svc-1",
  vaultId: "v1",
  kind: "api_key",
  name: "Stripe test key",
  app: null,
  hosts: ["api.stripe.com"],
  state: "ready",
  permissionSummary: { service: "allow", allow: 0, ask: 0, never: 0 },
  createdAt: "2026-11-01T10:00:00.000Z",
};

const PERMISSIONS = { service: "ask", tools: [] };
const PLANTED_VALUE = "sk_test_planted_0123456789";

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0],
  init: apiFetch.mock.calls[n]?.[1],
});

afterEach(() => {
  // Every call a case made is one the spec has, under the spec's names.
  everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("/v2 services client", () => {
  it("lists a vault's first page with the API's page size and no cursor", async () => {
    apiFetch.mockResolvedValue(json({ data: [SERVICE], nextCursor: "c2" }));
    const page = await list("v1");
    expect(page.nextCursor).toBe("c2");
    expect(call().path).toBe("/v2/vaults/v1/services?limit=50");
    expect(call().init?.method).toBe("GET");
  });

  it("sends the cursor, and keeps a crafted vault id one segment", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list("../me?x=1", "abc.def");
    const url = new URL(call().path ?? "", "http://x");
    expect(url.pathname).toBe("/v2/vaults/..%2Fme%3Fx%3D1/services");
    expect(url.searchParams.get("cursor")).toBe("abc.def");
    expect([...url.searchParams.keys()].sort()).toEqual(["cursor", "limit"]);
  });

  it("reads a service and its permissions by an encoded id", async () => {
    apiFetch.mockResolvedValueOnce(json(SERVICE));
    expect((await get("a/b")).name).toBe("Stripe test key");
    expect(call(0).path).toBe("/v2/services/a%2Fb");
    expect(call(0).init?.method).toBe("GET");

    apiFetch.mockResolvedValueOnce(json(PERMISSIONS));
    expect((await permissions("a/b")).service).toBe("ask");
    expect(call(1).path).toBe("/v2/services/a%2Fb/permissions");
    expect(call(1).init?.method).toBe("GET");
  });

  it("moves with the target vault alone, a body the API's schema takes", async () => {
    apiFetch.mockResolvedValue(json({ ...SERVICE, vaultId: "v2" }));
    expect((await move("svc-1", "v2")).vaultId).toBe("v2");
    expect(call().path).toBe("/v2/services/svc-1");
    expect(call().init?.method).toBe("PATCH");
    const body: unknown = JSON.parse(String(call().init?.body));
    expect(body).toEqual({ vaultId: "v2" });
    expect(updateServiceBodySchema.safeParse(body).success).toBe(true);
  });

  const API_KEY = {
    kind: "api_key" as const,
    name: "Stripe test key",
    value: "sk_test_planted",
    hostPattern: "api.stripe.com",
    injectionConfig: {
      headerName: "Authorization",
      valueFormat: "Bearer {value}",
    },
  };

  it("adds a key with one POST to its vault, a body the API's schema takes", async () => {
    apiFetch.mockResolvedValue(json(SERVICE, 201));
    expect(await create("v1", API_KEY, "idem-1")).toEqual(SERVICE);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(call().path).toBe("/v2/vaults/v1/services");
    expect(call().init?.method).toBe("POST");
    const body: unknown = JSON.parse(String(call().init?.body));
    expect(body).toEqual(API_KEY);
    expect(createServiceBodySchema.safeParse(body).success).toBe(true);
  });

  it("sends the idempotency key it was given, so a repeat adds one key", async () => {
    apiFetch.mockImplementation(async () => json(SERVICE, 201));
    await create("v1", API_KEY, "idem-1");
    await create("v1", API_KEY, "idem-1");
    await create("v1", API_KEY, "idem-2");
    expect(
      apiFetch.mock.calls.map(([, init]) =>
        new Headers(init?.headers).get("Idempotency-Key"),
      ),
    ).toEqual(["idem-1", "idem-1", "idem-2"]);
  });

  // The key goes in the body, once. It is in no URL, where a proxy or a
  // log would keep it, and in no header.
  it("puts a key's value in the body alone, and keeps a crafted vault id one segment", async () => {
    apiFetch.mockResolvedValue(json(SERVICE, 201));
    await create(
      "../me?x=1",
      {
        kind: "llm_key",
        name: "Team",
        value: "sk-ant-planted",
        provider: "anthropic",
      },
      "idem-3",
    );
    const url = new URL(call().path ?? "", "http://x");
    expect(url.pathname).toBe("/v2/vaults/..%2Fme%3Fx%3D1/services");
    expect(url.search).toBe("");
    expect(call().path).not.toContain("sk-ant-planted");
    const headers = [...new Headers(call().init?.headers).entries()];
    expect(JSON.stringify(headers)).not.toContain("sk-ant-planted");
    const body: unknown = JSON.parse(String(call().init?.body));
    expect(body).toMatchObject({ value: "sk-ant-planted" });
    expect(createServiceBodySchema.safeParse(body).success).toBe(true);
  });

  it("renames, and turns plain HTTP on, with that one field and a body the API's schema takes", async () => {
    apiFetch.mockImplementation(async () => json(SERVICE));
    await renameService("a/b", "Stripe live");
    await setPlainHttp("s1", true);
    expect(call(0).path).toBe("/v2/services/a%2Fb");
    expect(call(1).path).toBe("/v2/services/s1");
    const bodies = [0, 1].map((n) => JSON.parse(String(call(n).init?.body)));
    expect(bodies).toEqual([{ name: "Stripe live" }, { allowPlainHttp: true }]);
    for (const n of [0, 1]) {
      expect(call(n).init?.method).toBe("PATCH");
      expect(updateServiceBodySchema.safeParse(bodies[n]).success).toBe(true);
    }
  });

  it("lists a vault's deleted services under ?deleted=true, with the cursor", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await listDeleted("v/1");
    await listDeleted("v1", "next-1");
    expect(call(0).path).toBe(
      "/v2/vaults/v%2F1/services?deleted=true&limit=50",
    );
    expect(call(1).path).toBe(
      "/v2/vaults/v1/services?deleted=true&cursor=next-1&limit=50",
    );
  });

  it("restores with a POST and no body, and destroys with ?destroy=true", async () => {
    apiFetch.mockResolvedValueOnce(json(SERVICE));
    await restore("a/b");
    expect(call(0).path).toBe("/v2/services/a%2Fb/restore");
    expect(call(0).init?.method).toBe("POST");
    expect(call(0).init?.body).toBeUndefined();

    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(destroy("a/b")).resolves.toBeUndefined();
    expect(call(1).path).toBe("/v2/services/a%2Fb?destroy=true");
    expect(call(1).init?.method).toBe("DELETE");
    expect(call(1).init?.body).toBeUndefined();
  });

  it("replaces a value in the body alone, naming the version the person read in If-Match", async () => {
    apiFetch.mockResolvedValue(json({ ...SERVICE, version: 4 }));
    await replaceValue("a/b", PLANTED_VALUE, 3);
    expect(call().path).toBe("/v2/services/a%2Fb/value");
    expect(call().init?.method).toBe("PUT");
    const body: unknown = JSON.parse(String(call().init?.body));
    expect(body).toEqual({ value: PLANTED_VALUE });
    expect(replaceValueBodySchema.safeParse(body).success).toBe(true);
    const headers = new Headers(call().init?.headers);
    // A quoted version, as an entity tag is written.
    expect(headers.get("If-Match")).toBe('"3"');
    // The value is in the body and nowhere else, and the write names no
    // organization or vault of its own.
    expect(call().path).not.toContain(PLANTED_VALUE);
    expect([...headers.values()].join(" ")).not.toContain(PLANTED_VALUE);
    expect(headers.has("X-Organization-Id")).toBe(false);
    expect(headers.has("X-Workspace-Id")).toBe(false);
  });

  it("deletes with no body", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(remove("svc-1")).resolves.toBeUndefined();
    expect(call().path).toBe("/v2/services/svc-1");
    expect(call().init?.method).toBe("DELETE");
    expect(call().init?.body).toBeUndefined();
  });

  it("puts the permissions it was given, a body the API's schema takes", async () => {
    apiFetch.mockResolvedValue(json(PERMISSIONS));
    const write = {
      service: "ask" as const,
      tools: [{ tool: "list_charges", level: "allow" as const }],
    };
    await putPermissions("svc-1", write);
    expect(call().path).toBe("/v2/services/svc-1/permissions");
    expect(call().init?.method).toBe("PUT");
    const body: unknown = JSON.parse(String(call().init?.body));
    expect(body).toEqual(write);
    expect(putPermissionsBodySchema.safeParse(body).success).toBe(true);
  });

  // Every call keeps the organization `apiFetch` reads off the URL: only
  // `/v2/me` may drop it (`v2-scope.test.ts`).
  it("never overrides the organization or the vault header", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list("v1");
    await get("svc-1");
    await permissions("svc-1");
    await move("svc-1", "v2");
    await putPermissions("svc-1", { service: "allow", tools: [] });
    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await remove("svc-1");
    await create("v1", API_KEY, "idem-1");
    expect(apiFetch).toHaveBeenCalledTimes(7);
    for (const [, init] of apiFetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.has("X-Organization-Id")).toBe(false);
      expect(headers.has("X-Workspace-Id")).toBe(false);
    }
  });

  it("throws the API's refusal with its status and request id", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "conflict",
            message: "A policy rule names this key.",
            details: [],
            requestId: "req-9",
          },
        },
        409,
      ),
    );
    const error = await move("svc-1", "v2").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 409, requestId: "req-9" });
  });

  // Services are write-only: what a screen reads has no field for a value.
  it("reads no field named like a value", () => {
    const named = /value|token|secret|password|credential/i;
    const fields = [
      ...Object.keys(serviceSchema.shape),
      ...Object.keys(serviceSchema.shape.permissionSummary.shape),
      ...Object.keys(permissionsSchema.shape),
      ...Object.keys(permissionsSchema.shape.tools.element.shape),
    ];
    expect(fields.length).toBeGreaterThan(10);
    expect(fields.filter((field) => named.test(field))).toEqual([]);
  });
});
