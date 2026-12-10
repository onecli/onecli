import { afterEach, describe, expect, it, vi } from "vitest";
import { specOperation } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { counts } = await import("./v2-counts");
const { V2ApiError } = await import("./v2-client");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2 counts client", () => {
  it("reads the totals with one GET, and answers them as the API sent them", async () => {
    const answer = { vaults: 2, services: 5, sessions: 1 };
    apiFetch.mockResolvedValue(json(answer));
    expect(await counts()).toEqual(answer);
    expect(apiFetch).toHaveBeenCalledTimes(1);
    const [path, init] = apiFetch.mock.calls[0] ?? [];
    expect(path).toBe("/v2/counts");
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
    // The screen's organization is added under it: none is named here.
    expect(new Headers(init?.headers).has("X-Organization-Id")).toBe(false);
    specOperation("GET", "/v2/counts");
  });

  it("throws a refusal as a V2ApiError with its status", async () => {
    apiFetch.mockResolvedValue(
      json({ error: { code: "forbidden", message: "no", details: [] } }, 403),
    );
    const error: unknown = await counts().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(V2ApiError);
    expect(error).toMatchObject({ status: 403 });
  });
});
