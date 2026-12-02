import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayFetchOptions } from "@/lib/gateway-auth-types";

vi.mock("@/hooks/use-vault-status", () => ({
  getGatewayApiUrl: () => "https://gw.test",
}));

const auth = vi.hoisted(() => ({
  getGatewayFetchOptions:
    vi.fn<(vaultId?: string) => Promise<GatewayFetchOptions>>(),
}));
vi.mock("@/lib/gateway-auth", () => auth);

const { invalidateGatewayCache } = await import("./cache");

const gatewayFetch =
  vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

beforeEach(() => {
  vi.stubGlobal("fetch", gatewayFetch);
  gatewayFetch.mockResolvedValue(new Response("{}", { status: 200 }));
  auth.getGatewayFetchOptions.mockImplementation(async (vaultId) => {
    const headers: Record<string, string> = {};
    if (vaultId) headers["X-Workspace-Id"] = vaultId;
    return { headers, credentials: "include" };
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  gatewayFetch.mockReset();
  auth.getGatewayFetchOptions.mockReset();
});

describe("invalidateGatewayCache", () => {
  it("with no vault given, asks for the options with none, as before", async () => {
    await invalidateGatewayCache();
    expect(auth.getGatewayFetchOptions).toHaveBeenCalledTimes(1);
    expect(auth.getGatewayFetchOptions).toHaveBeenCalledWith(undefined);
    expect(gatewayFetch).toHaveBeenCalledTimes(1);
    expect(gatewayFetch.mock.calls[0]?.[0]).toBe(
      "https://gw.test/v1/cache/invalidate",
    );
    expect(gatewayFetch.mock.calls[0]?.[1]).toEqual({
      method: "POST",
      headers: {},
      credentials: "include",
    });
  });

  it("names the vault it is given", async () => {
    await invalidateGatewayCache("vault-1");
    expect(auth.getGatewayFetchOptions).toHaveBeenCalledWith("vault-1");
    expect(gatewayFetch.mock.calls[0]?.[1]).toEqual({
      method: "POST",
      headers: { "X-Workspace-Id": "vault-1" },
      credentials: "include",
    });
  });

  it("swallows a gateway that cannot be reached", async () => {
    gatewayFetch.mockRejectedValue(new TypeError("Failed to fetch"));
    await expect(invalidateGatewayCache("vault-1")).resolves.toBeUndefined();
  });
});
