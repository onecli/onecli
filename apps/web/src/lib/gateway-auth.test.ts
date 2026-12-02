import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `getGatewayFetchOptions` branches on `bearerAuth` from
 * `@private/browser-auth`, a build answer. Each case mocks that seam and
 * re-imports the module fresh.
 */
const loadGetGatewayFetchOptions = async (bearerAuth: boolean) => {
  vi.resetModules();
  vi.doMock("@private/browser-auth", () => ({
    bearerAuth,
    pinnedOrigins: bearerAuth,
  }));
  vi.doMock("@/lib/api-fetch", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/lib/api-fetch")>()),
    getAuthToken: async () => "id-token",
  }));
  const { getGatewayFetchOptions } = await import("./gateway-auth");
  return getGatewayFetchOptions;
};

afterEach(() => {
  vi.doUnmock("@private/browser-auth");
  vi.doUnmock("@/lib/api-fetch");
  vi.unstubAllGlobals();
});

describe("getGatewayFetchOptions", () => {
  it("cookie build: rides the session cookie, no auth headers", async () => {
    const getGatewayFetchOptions = await loadGetGatewayFetchOptions(false);
    await expect(getGatewayFetchOptions()).resolves.toEqual({
      headers: {},
      credentials: "include",
    });
  });

  // Without the header the gateway falls back to the user's default
  // workspace, so approvals in any other workspace would be invisible from
  // that workspace's own pages.
  it("cookie build: names the active workspace from the /w/<id>/ URL", async () => {
    vi.stubGlobal("window", {
      location: { pathname: "/w/ws-1/agents/ag-1/connections" },
    });
    const getGatewayFetchOptions = await loadGetGatewayFetchOptions(false);
    await expect(getGatewayFetchOptions()).resolves.toEqual({
      headers: { "X-Workspace-Id": "ws-1" },
      credentials: "include",
    });
  });

  it("bearer build: sends the token and the workspace, never the cookie", async () => {
    const getGatewayFetchOptions = await loadGetGatewayFetchOptions(true);
    await expect(getGatewayFetchOptions("vlt-9")).resolves.toEqual({
      headers: { Authorization: "Bearer id-token", "X-Workspace-Id": "vlt-9" },
    });
  });
});
