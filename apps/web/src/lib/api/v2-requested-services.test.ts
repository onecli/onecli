import { afterEach, describe, expect, it, vi } from "vitest";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { clear, list } = await import("./v2-requested-services");

const call = () => ({
  path: apiFetch.mock.calls[0]?.[0] ?? "",
  method: apiFetch.mock.calls[0]?.[1]?.method ?? "",
});

afterEach(() => {
  apiFetch.mockReset();
});

describe("/v2 requested services client", () => {
  it("reads what agents asked for on a vault, as a plain list", async () => {
    const services = [
      { name: "github", kind: "app", requestedAt: "2026-12-15T10:00:00.000Z" },
    ];
    apiFetch.mockResolvedValue(new Response(JSON.stringify({ services })));
    await expect(list("v1")).resolves.toEqual(services);
    expect(call()).toEqual({
      path: "/v2/vaults/v1/requested-services",
      method: "GET",
    });
  });

  it("clears the vault's list", async () => {
    apiFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(clear("v1")).resolves.toBeUndefined();
    expect(call()).toEqual({
      path: "/v2/vaults/v1/requested-services",
      method: "DELETE",
    });
  });

  it("keeps a vault id from adding a segment to the address", async () => {
    apiFetch.mockResolvedValue(new Response(JSON.stringify({ services: [] })));
    await list("a/b");
    expect(call().path).toBe("/v2/vaults/a%2Fb/requested-services");
  });
});
