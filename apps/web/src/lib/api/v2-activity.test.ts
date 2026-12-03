import { afterEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const activity = await import("./v2-activity");
const usage = await import("./v2-usage");
const { V2ApiError } = await import("./v2-client");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

const urlOf = (n = 0) => new URL(apiFetch.mock.calls[n]?.[0] ?? "", "http://x");

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2/activity client", () => {
  it("asks for the first page with the API's page size and no empty filter", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await activity.list({ vault: "", agent: null });
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/activity?limit=50");
    expect(apiFetch.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it("sends every filter and the cursor, encoded", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: "c3" }));
    const page = await activity.list(
      {
        vault: "v 1&x",
        agent: "a1",
        result: "rate_limited",
        from: "2026-11-20T00:00:00.000Z",
        to: "2026-11-26T00:00:00+02:00",
      },
      "c2",
    );
    expect(page.nextCursor).toBe("c3");
    const url = urlOf();
    expect(url.pathname).toBe("/v2/activity");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      vault: "v 1&x",
      agent: "a1",
      result: "rate_limited",
      from: "2026-11-20T00:00:00.000Z",
      to: "2026-11-26T00:00:00+02:00",
      cursor: "c2",
      limit: "50",
    });
  });

  it("throws the API's refusal", async () => {
    apiFetch.mockResolvedValue(
      json(
        { error: { code: "invalid", message: "Bad cursor.", details: [] } },
        400,
      ),
    );
    await expect(activity.list({}, "junk")).rejects.toBeInstanceOf(V2ApiError);
  });
});

describe("/v2/usage client", () => {
  it("asks for the span and nothing else when no filter is set", async () => {
    apiFetch.mockResolvedValue(json({}));
    await usage.summary(4);
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/usage?days=4");
  });

  it("sends the vault and the agent", async () => {
    apiFetch.mockResolvedValue(json({}));
    await usage.summary(30, { vault: "v1", agent: "a/1" });
    expect(Object.fromEntries(urlOf().searchParams)).toEqual({
      days: "30",
      vault: "v1",
      agent: "a/1",
    });
  });

  it("reads names from the first page of vaults and agents, ids and names only", async () => {
    apiFetch.mockResolvedValueOnce(
      json({
        data: [{ id: "v1", name: "Prod", itemCount: 3 }],
        nextCursor: "more",
      }),
    );
    apiFetch.mockResolvedValueOnce(
      json({ data: [{ id: "a1", name: "Bot", runtime: "docker" }] }),
    );
    expect(await usage.vaultNames()).toEqual([{ id: "v1", name: "Prod" }]);
    expect(await usage.agentNames()).toEqual([{ id: "a1", name: "Bot" }]);
    expect(apiFetch.mock.calls.map(([path]) => path)).toEqual([
      "/v2/vaults?limit=100",
      "/v2/agents?limit=100",
    ]);
  });
});
