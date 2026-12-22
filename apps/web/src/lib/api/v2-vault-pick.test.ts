import { afterEach, describe, expect, it, vi } from "vitest";
import { everyCallInSpec } from "./spec-for-tests";

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { vaultsPage } = await import("./v2-vault-pick");

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200 });

afterEach(() => {
  everyCallInSpec(apiFetch.mock.calls);
  apiFetch.mockReset();
});

describe("a page of the vaults of a pick", () => {
  it("reads the first page in the organization picked", async () => {
    apiFetch.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    await vaultsPage("org-1", null);
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/vaults?limit=100");
    expect(
      new Headers(apiFetch.mock.calls[0]?.[1]?.headers).get(
        "X-Organization-Id",
      ),
    ).toBe("org-1");
  });

  it("reads a later page from its cursor", async () => {
    apiFetch.mockResolvedValueOnce(json({ data: [], nextCursor: null }));
    await vaultsPage("org-1", "c1");
    expect(apiFetch.mock.calls[0]?.[0]).toBe("/v2/vaults?limit=100&cursor=c1");
  });
});
