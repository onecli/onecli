import { afterEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { create, get, list, pick, remove, rename } = await import("./v2-vaults");
const { V2ApiError } = await import("./v2-client");

const VAULT = {
  id: "v1",
  name: "Staging",
  slug: "staging",
  personal: false,
  agentCount: 2,
  itemCount: 3,
  createdAt: "2026-11-01T10:00:00.000Z",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0],
  init: apiFetch.mock.calls[n]?.[1],
});

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2/vaults client", () => {
  it("lists the first page with the API's page size and no empty params", async () => {
    apiFetch.mockResolvedValue(json({ data: [VAULT], nextCursor: "c2" }));
    const page = await list();
    expect(page.nextCursor).toBe("c2");
    expect(call().path).toBe("/v2/vaults?limit=50");
    expect(call().init?.method).toBe("GET");
  });

  it("sends the search and the cursor, encoded", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({ q: "a&b=c #1", cursor: "abc.def" });
    const url = new URL(call().path ?? "", "http://x");
    expect(url.pathname).toBe("/v2/vaults");
    expect(url.searchParams.get("q")).toBe("a&b=c #1");
    expect(url.searchParams.get("cursor")).toBe("abc.def");
    expect([...url.searchParams.keys()].sort()).toEqual([
      "cursor",
      "limit",
      "q",
    ]);
  });

  // Every call keeps the organization `apiFetch` reads off the URL: only
  // `/v2/me` may drop it (`v2-scope.test.ts`).
  it("never overrides the organization or the workspace header", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list({ q: "x" });
    await create("Staging", "key-1");
    await rename("v1", "Prod");
    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await remove("v1");
    for (const [, init] of apiFetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.has("X-Organization-Id")).toBe(false);
      expect(headers.has("X-Workspace-Id")).toBe(false);
    }
  });

  it("creates with the name and the Idempotency-Key it was given", async () => {
    apiFetch.mockResolvedValue(json(VAULT, 201));
    expect((await create("Staging", "key-1")).id).toBe("v1");
    expect(call().path).toBe("/v2/vaults");
    expect(call().init?.method).toBe("POST");
    expect(call().init?.body).toBe(JSON.stringify({ name: "Staging" }));
    expect(new Headers(call().init?.headers).get("Idempotency-Key")).toBe(
      "key-1",
    );
  });

  it("renames and deletes by an encoded id, so a crafted id stays one segment", async () => {
    apiFetch.mockResolvedValueOnce(json(VAULT));
    await rename("../me", "Prod");
    expect(call(0).path).toBe("/v2/vaults/..%2Fme");
    expect(call(0).init?.method).toBe("PATCH");
    expect(call(0).init?.body).toBe(JSON.stringify({ name: "Prod" }));

    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(remove("a/b?x=1")).resolves.toBeUndefined();
    expect(call(1).path).toBe("/v2/vaults/a%2Fb%3Fx%3D1");
    expect(call(1).init?.method).toBe("DELETE");
    expect(call(1).init?.body).toBeUndefined();
  });

  it("reads one vault by an encoded id", async () => {
    apiFetch.mockResolvedValue(json(VAULT));
    expect((await get("a/b?x=1")).name).toBe("Staging");
    expect(call().path).toBe("/v2/vaults/a%2Fb%3Fx%3D1");
    expect(call().init?.method).toBe("GET");
  });

  it("a picker asks for the first 20 that match, and never sends a cursor", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [VAULT], nextCursor: "c2" }),
    );
    await pick("");
    expect(call(0).path).toBe("/v2/vaults?limit=20");
    await pick("a&limit=100");
    const url = new URL(call(1).path ?? "", "http://x");
    expect(url.searchParams.get("q")).toBe("a&limit=100");
    expect(url.searchParams.getAll("limit")).toEqual(["20"]);
    expect(url.searchParams.has("cursor")).toBe(false);
  });

  it("throws the API's refusal with its status and request id", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "conflict",
            message: "taken",
            details: [],
            requestId: "req-9",
          },
        },
        409,
      ),
    );
    const error = await rename("v1", "Prod").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 409, requestId: "req-9" });
  });

  it("reads `personal` as the route answers it", async () => {
    apiFetch.mockResolvedValue(
      json({
        data: [VAULT, { ...VAULT, id: "v2", name: "Personal", personal: true }],
        nextCursor: null,
      }),
    );
    const { data } = await list();
    expect(data.map((v) => [v.id, v.personal])).toEqual([
      ["v1", false],
      ["v2", true],
    ]);
  });
});
