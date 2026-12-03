import { afterEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { disconnect, get, list, rename } = await import("./v2-agents");
const { V2ApiError } = await import("./v2-client");

const AGENT = {
  id: "a1",
  name: "qa-7f3a",
  vaultId: "v1",
  runtime: "docker",
  lastSeenAt: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  expiresAt: null,
  status: "active",
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const call = (n = 0) => ({
  path: apiFetch.mock.calls[n]?.[0] ?? "",
  init: apiFetch.mock.calls[n]?.[1],
});

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2/agents client", () => {
  it("lists one vault's agents with the page size and no empty params", async () => {
    apiFetch.mockResolvedValue(json({ data: [AGENT], nextCursor: null }));
    expect((await list({ vaultId: "v1" })).data[0]?.name).toBe("qa-7f3a");
    expect(call().path).toBe("/v2/agents?vault=v1&limit=50");
    expect(call().init?.method).toBe("GET");
  });

  it("sends the search, the cursor and a smaller limit, encoded", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await list({ vaultId: "v/1", q: "a&b #1", cursor: "c.2", limit: 1 });
    const url = new URL(call().path, "http://x");
    expect(url.pathname).toBe("/v2/agents");
    expect(url.searchParams.get("vault")).toBe("v/1");
    expect(url.searchParams.get("q")).toBe("a&b #1");
    expect(url.searchParams.get("cursor")).toBe("c.2");
    expect(url.searchParams.getAll("limit")).toEqual(["1"]);
  });

  it("reads, renames and disconnects by an encoded id", async () => {
    apiFetch.mockResolvedValueOnce(json(AGENT));
    await get("a/b?x=1");
    expect(call(0).path).toBe("/v2/agents/a%2Fb%3Fx%3D1");

    apiFetch.mockResolvedValueOnce(json(AGENT));
    await rename("../me", "Prod bot");
    expect(call(1).path).toBe("/v2/agents/..%2Fme");
    expect(call(1).init?.method).toBe("PATCH");
    expect(call(1).init?.body).toBe(JSON.stringify({ name: "Prod bot" }));

    apiFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    await expect(disconnect("a1")).resolves.toBeUndefined();
    expect(call(2).path).toBe("/v2/agents/a1");
    expect(call(2).init?.method).toBe("DELETE");
    expect(call(2).init?.body).toBeUndefined();
  });

  it("throws the API's refusal with its status and request id", async () => {
    apiFetch.mockResolvedValue(
      json(
        {
          error: {
            code: "not_found",
            message: "No such agent.",
            details: [],
            requestId: "req-4",
          },
        },
        404,
      ),
    );
    const error = await get("a1").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 404, requestId: "req-4" });
  });
});

describe("the agents client's headers", () => {
  it("never overrides the organization or the workspace header", async () => {
    apiFetch.mockImplementation(async () =>
      json({ data: [], nextCursor: null }),
    );
    await list({ vaultId: "v1" });
    for (const [, init] of apiFetch.mock.calls) {
      const headers = new Headers(init?.headers);
      expect(headers.has("X-Organization-Id")).toBe(false);
      expect(headers.has("X-Workspace-Id")).toBe(false);
    }
  });
});
