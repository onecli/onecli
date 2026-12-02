import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createItemBodySchema,
  itemSchema,
  permissionsSchema,
  putPermissionsBodySchema,
  updateItemBodySchema,
} from "@onecli/api/lib/openapi/items";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { create, get, list, move, permissions, putPermissions, remove } =
  await import("./v2-items");
const { V2ApiError } = await import("./v2-client");

const ITEM = {
  id: "i1",
  vaultId: "v1",
  kind: "api_key",
  name: "Stripe test key",
  service: null,
  hosts: ["api.stripe.com"],
  state: "ready",
  permissionSummary: { item: "allow", allow: 0, ask: 0, never: 0 },
  createdAt: "2026-11-01T10:00:00.000Z",
};

const PERMISSIONS = { item: "ask", tools: [] };

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0],
  init: apiFetch.mock.calls[n]?.[1],
});

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2 items client", () => {
  it("lists a vault's first page with the API's page size and no cursor", async () => {
    apiFetch.mockResolvedValue(json({ data: [ITEM], nextCursor: "c2" }));
    const page = await list("v1");
    expect(page.nextCursor).toBe("c2");
    expect(call().path).toBe("/v2/vaults/v1/items?limit=50");
    expect(call().init?.method).toBe("GET");
  });

  it("sends the cursor, and keeps a crafted vault id one segment", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list("../me?x=1", "abc.def");
    const url = new URL(call().path ?? "", "http://x");
    expect(url.pathname).toBe("/v2/vaults/..%2Fme%3Fx%3D1/items");
    expect(url.searchParams.get("cursor")).toBe("abc.def");
    expect([...url.searchParams.keys()].sort()).toEqual(["cursor", "limit"]);
  });

  it("reads an item and its permissions by an encoded id", async () => {
    apiFetch.mockResolvedValueOnce(json(ITEM));
    expect((await get("a/b")).name).toBe("Stripe test key");
    expect(call(0).path).toBe("/v2/items/a%2Fb");
    expect(call(0).init?.method).toBe("GET");

    apiFetch.mockResolvedValueOnce(json(PERMISSIONS));
    expect((await permissions("a/b")).item).toBe("ask");
    expect(call(1).path).toBe("/v2/items/a%2Fb/permissions");
    expect(call(1).init?.method).toBe("GET");
  });

  it("moves with the target vault alone, a body the API's schema takes", async () => {
    apiFetch.mockResolvedValue(json({ ...ITEM, vaultId: "v2" }));
    expect((await move("i1", "v2")).vaultId).toBe("v2");
    expect(call().path).toBe("/v2/items/i1");
    expect(call().init?.method).toBe("PATCH");
    const body: unknown = JSON.parse(String(call().init?.body));
    expect(body).toEqual({ vaultId: "v2" });
    expect(updateItemBodySchema.safeParse(body).success).toBe(true);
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
    apiFetch.mockResolvedValue(json(ITEM, 201));
    expect(await create("v1", API_KEY, "idem-1")).toEqual(ITEM);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    expect(call().path).toBe("/v2/vaults/v1/items");
    expect(call().init?.method).toBe("POST");
    const body: unknown = JSON.parse(String(call().init?.body));
    expect(body).toEqual(API_KEY);
    expect(createItemBodySchema.safeParse(body).success).toBe(true);
  });

  it("sends the idempotency key it was given, so a repeat adds one key", async () => {
    apiFetch.mockImplementation(async () => json(ITEM, 201));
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
    apiFetch.mockResolvedValue(json(ITEM, 201));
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
    expect(url.pathname).toBe("/v2/vaults/..%2Fme%3Fx%3D1/items");
    expect(url.search).toBe("");
    expect(call().path).not.toContain("sk-ant-planted");
    const headers = [...new Headers(call().init?.headers).entries()];
    expect(JSON.stringify(headers)).not.toContain("sk-ant-planted");
    const body: unknown = JSON.parse(String(call().init?.body));
    expect(body).toMatchObject({ value: "sk-ant-planted" });
    expect(createItemBodySchema.safeParse(body).success).toBe(true);
  });

  it("deletes with no body", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(remove("i1")).resolves.toBeUndefined();
    expect(call().path).toBe("/v2/items/i1");
    expect(call().init?.method).toBe("DELETE");
    expect(call().init?.body).toBeUndefined();
  });

  it("puts the permissions it was given, a body the API's schema takes", async () => {
    apiFetch.mockResolvedValue(json(PERMISSIONS));
    const write = {
      item: "ask" as const,
      tools: [{ tool: "list_charges", level: "allow" as const }],
    };
    await putPermissions("i1", write);
    expect(call().path).toBe("/v2/items/i1/permissions");
    expect(call().init?.method).toBe("PUT");
    const body: unknown = JSON.parse(String(call().init?.body));
    expect(body).toEqual(write);
    expect(putPermissionsBodySchema.safeParse(body).success).toBe(true);
  });

  // Every call keeps the organization `apiFetch` reads off the URL: only
  // `/v2/me` may drop it (`v2-scope.test.ts`).
  it("never overrides the organization or the workspace header", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list("v1");
    await get("i1");
    await permissions("i1");
    await move("i1", "v2");
    await putPermissions("i1", { item: "allow", tools: [] });
    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await remove("i1");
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
    const error = await move("i1", "v2").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 409, requestId: "req-9" });
  });

  // Items are write-only: what a screen reads has no field for a value.
  it("reads no field named like a value", () => {
    const named = /value|token|secret|password|credential/i;
    const fields = [
      ...Object.keys(itemSchema.shape),
      ...Object.keys(itemSchema.shape.permissionSummary.shape),
      ...Object.keys(permissionsSchema.shape),
      ...Object.keys(permissionsSchema.shape.tools.element.shape),
    ];
    expect(fields.length).toBeGreaterThan(10);
    expect(fields.filter((field) => named.test(field))).toEqual([]);
  });
});
