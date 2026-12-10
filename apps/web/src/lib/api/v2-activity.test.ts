import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";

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
  // Every call a case made is one the spec has, under the spec's names.
  everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("/v2/activity client", () => {
  it("asks for the first page with the API's page size and no empty filter", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: null }));
    await activity.list({ vault: "", session: null });
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/activity?limit=50");
    expect(apiFetch.mock.calls[0]?.[1]?.method).toBe("GET");
  });

  it("sends every filter and the cursor, encoded", async () => {
    apiFetch.mockResolvedValue(json({ data: [], nextCursor: "c3" }));
    const page = await activity.list(
      {
        vault: "v 1&x",
        session: "sess-1",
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
      session: "sess-1",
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

  it("sends the vault and the session", async () => {
    apiFetch.mockResolvedValue(json({}));
    await usage.summary(30, { vault: "v1", session: "a/1" });
    expect(Object.fromEntries(urlOf().searchParams)).toEqual({
      days: "30",
      vault: "v1",
      session: "a/1",
    });
  });

  it("reads names from the first page of vaults and sessions, ids and names only", async () => {
    apiFetch.mockResolvedValueOnce(
      json({
        data: [{ id: "v1", name: "Prod", serviceCount: 3 }],
        nextCursor: "more",
      }),
    );
    apiFetch.mockResolvedValueOnce(
      json({ data: [{ id: "sess-1", name: "Bot", runtime: "docker" }] }),
    );
    expect(await usage.vaultNames()).toEqual([{ id: "v1", name: "Prod" }]);
    expect(await usage.sessionNames()).toEqual([{ id: "sess-1", name: "Bot" }]);
    expect(apiFetch.mock.calls.map(([path]) => path)).toEqual([
      "/v2/vaults?limit=100",
      "/v2/agent-sessions?limit=100",
    ]);
  });

  it("reads one vault's sessions when the page is about a vault", async () => {
    apiFetch.mockResolvedValueOnce(
      json({ data: [{ id: "sess-1", name: "Bot" }] }),
    );
    expect(await usage.sessionNames("v 1")).toEqual([
      { id: "sess-1", name: "Bot" },
    ]);
    const [path] = apiFetch.mock.calls[0] ?? [];
    const query = new URL(String(path), "http://api.test").searchParams;
    expect(query.get("vault")).toBe("v 1");
    expect(query.get("limit")).toBe("100");
  });
});
