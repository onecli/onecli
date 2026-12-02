// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  PairInput,
  SourceProvider,
  SourceStatus,
} from "@/lib/api/gateway-sources";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2Page } from "@/lib/api/v2-client";
import type { VaultSource } from "@/lib/api/v2-sources";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<VaultSource>>>(),
}));
vi.mock("@/lib/api/v2-sources", () => api);

const gateway = vi.hoisted(() => ({
  status:
    vi.fn<
      (vaultId: string, provider: SourceProvider) => Promise<SourceStatus>
    >(),
  pair: vi.fn<(vaultId: string, input: PairInput) => Promise<void>>(),
  unpair: vi.fn<(vaultId: string, provider: SourceProvider) => Promise<void>>(),
}));
vi.mock("@/lib/api/gateway-sources", async (original) => ({
  ...(await original<typeof import("@/lib/api/gateway-sources")>()),
  ...gateway,
}));

const cache = vi.hoisted(() => ({
  invalidateGatewayCache: vi.fn<(vaultId?: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/cache", () => cache);

const { usePairSource, useSourceStatus, useSources, useUnpairSource } =
  await import("./use-sources");
const { GatewaySourceError } = await import("@/lib/api/gateway-sources");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const TOKEN = "ops_planted-service-account-token-0123456789";
const TYPED: PairInput = { provider: "onepassword", token: TOKEN };

const source = (provider: string): VaultSource => ({
  id: `src-${provider}`,
  provider,
  name: null,
  status: "paired",
  lastConnectedAt: null,
  createdAt: "2026-11-04T10:00:00.000Z",
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: "req-1",
  });

const setup = () => {
  // The app's own retry default is left out on purpose: the hooks set
  // their own rule, and these tests check it.
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

/** Everything the client holds, queries and mutations, as one text. */
const held = (client: QueryClient): string =>
  JSON.stringify({
    queries: client
      .getQueryCache()
      .getAll()
      .map((query) => ({ key: query.queryKey, state: query.state })),
    mutations: client
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
  });

const k = () => queryKeys.v2;

/** Seeds this vault's reads, another vault's, and reads of other kinds. */
const seed = (client: QueryClient) => {
  client.setQueryData(k().sources.list("v1"), { seeded: 1 });
  client.setQueryData(k().sources.status("v1", "bitwarden"), { seeded: 1 });
  client.setQueryData(k().sources.status("v1", "onepassword"), { seeded: 1 });
  client.setQueryData(k().sources.list("v2"), { seeded: 1 });
  client.setQueryData(k().sources.status("v2", "bitwarden"), { seeded: 1 });
  client.setQueryData(k().vaults.list("", null), { seeded: 1 });
  client.setQueryData(k().orgApps.list(), { seeded: 1 });
  client.setQueryData(queryKeys.me(), { seeded: 1 });
};

const stale = (client: QueryClient, key: readonly unknown[]) =>
  client.getQueryState(key)?.isInvalidated;

const expectThisVaultStale = (client: QueryClient, is: boolean) => {
  expect(stale(client, k().sources.list("v1"))).toBe(is);
  expect(stale(client, k().sources.status("v1", "bitwarden"))).toBe(is);
  expect(stale(client, k().sources.status("v1", "onepassword"))).toBe(is);
};

const expectOthersFresh = (client: QueryClient) => {
  expect(stale(client, k().sources.list("v2"))).toBe(false);
  expect(stale(client, k().sources.status("v2", "bitwarden"))).toBe(false);
  expect(stale(client, k().vaults.list("", null))).toBe(false);
  expect(stale(client, k().orgApps.list())).toBe(false);
  expect(stale(client, queryKeys.me())).toBe(false);
};

afterEach(() => {
  api.list.mockReset();
  for (const fn of Object.values(gateway)) fn.mockReset();
  cache.invalidateGatewayCache.mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("useSources", () => {
  it("is pending, then holds the vault's one page under that vault's key", async () => {
    api.list.mockResolvedValue({
      data: [source("bitwarden")],
      nextCursor: null,
    });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useSources("v1"), { wrapper });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([source("bitwarden")]);
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.list).toHaveBeenCalledWith("v1");
    expect(client.getQueryData(k().sources.list("v1"))).toEqual([
      source("bitwarden"),
    ]);
    expect(client.getQueryData(k().sources.list("v2"))).toBeUndefined();
  });

  it("asks nothing while it is held back, and asks once it is let go", async () => {
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useSources("v1", { enabled }),
      { wrapper, initialProps: { enabled: false } },
    );
    await new Promise((done) => setTimeout(done, 20));
    expect(api.list).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("does not ask again after a refusal", async () => {
    api.list.mockRejectedValue(refusal(403));
    const { wrapper } = setup();
    const { result } = renderHook(() => useSources("v1"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("asks once more after a server error", async () => {
    api.list.mockRejectedValue(refusal(500));
    const { wrapper } = setup();
    const { result } = renderHook(() => useSources("v1"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});

describe("useSourceStatus", () => {
  it("asks the gateway about its vault and its password manager, under their own key", async () => {
    gateway.status.mockResolvedValue({ paired: true, reachable: true });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useSourceStatus("v1", "bitwarden"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(gateway.status).toHaveBeenCalledTimes(1);
    expect(gateway.status).toHaveBeenCalledWith("v1", "bitwarden");
    expect(client.getQueryData(k().sources.status("v1", "bitwarden"))).toEqual({
      paired: true,
      reachable: true,
    });
    expect(
      client.getQueryData(k().sources.status("v1", "onepassword")),
    ).toBeUndefined();
    expect(
      client.getQueryData(k().sources.status("v2", "bitwarden")),
    ).toBeUndefined();
  });

  it("asks nothing while it is held back", async () => {
    const { wrapper } = setup();
    renderHook(() => useSourceStatus("v1", "bitwarden", { enabled: false }), {
      wrapper,
    });
    await new Promise((done) => setTimeout(done, 20));
    expect(gateway.status).not.toHaveBeenCalled();
  });

  it("does not ask again on its own after a failure", async () => {
    gateway.status.mockRejectedValue(new GatewaySourceError("unreachable"));
    const { wrapper } = setup();
    const { result } = renderHook(() => useSourceStatus("v1", "bitwarden"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(gateway.status).toHaveBeenCalledTimes(1);
  });
});

describe("usePairSource", () => {
  it("pairs with its vault and says so", async () => {
    gateway.pair.mockResolvedValue(undefined);
    const { wrapper } = setup();
    const { result } = renderHook(() => usePairSource("v1"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(TYPED);
    });
    expect(gateway.pair).toHaveBeenCalledTimes(1);
    expect(gateway.pair).toHaveBeenCalledWith("v1", TYPED);
    expect(toast.success).toHaveBeenCalledWith("1Password connected");
    expect(JSON.stringify(vi.mocked(toast.success).mock.calls)).not.toContain(
      TOKEN,
    );
  });

  it("marks this vault's reads stale, and no other vault's or kind's", async () => {
    gateway.pair.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    seed(client);
    const { result } = renderHook(() => usePairSource("v1"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(TYPED);
    });
    expectThisVaultStale(client, true);
    expectOthersFresh(client);
  });

  it("tells the gateway to drop what it cached, naming this vault", async () => {
    gateway.pair.mockResolvedValue(undefined);
    const { wrapper } = setup();
    const { result } = renderHook(() => usePairSource("v1"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(TYPED);
    });
    expect(cache.invalidateGatewayCache).toHaveBeenCalledTimes(1);
    expect(cache.invalidateGatewayCache).toHaveBeenCalledWith("v1");
  });

  it("keeps what was typed nowhere once the call is let go", async () => {
    gateway.pair.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => usePairSource("v1"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(TYPED);
    });
    act(() => result.current.reset());
    await waitFor(() => expect(held(client)).not.toContain(TOKEN));
  });

  it("keeps what was typed nowhere once its screen is gone", async () => {
    gateway.pair.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result, unmount } = renderHook(() => usePairSource("v1"), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync(TYPED);
    });
    unmount();
    await waitFor(() => expect(held(client)).not.toContain(TOKEN));
  });

  it("on a failure: no toast, nothing stale, the gateway not told, the error kept", async () => {
    gateway.pair.mockRejectedValue(new GatewaySourceError("rejected"));
    const { client, wrapper } = setup();
    seed(client);
    const { result } = renderHook(() => usePairSource("v1"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(TYPED).catch(() => undefined);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(GatewaySourceError);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expectThisVaultStale(client, false);
    expectOthersFresh(client);
    expect(cache.invalidateGatewayCache).not.toHaveBeenCalled();
  });
});

describe("useUnpairSource", () => {
  it("unpairs from its vault, says so, marks this vault stale and tells the gateway", async () => {
    gateway.unpair.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    seed(client);
    const { result } = renderHook(() => useUnpairSource("v1"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync("bitwarden");
    });
    expect(gateway.unpair).toHaveBeenCalledTimes(1);
    expect(gateway.unpair).toHaveBeenCalledWith("v1", "bitwarden");
    expect(toast.success).toHaveBeenCalledWith("Bitwarden disconnected");
    expectThisVaultStale(client, true);
    expectOthersFresh(client);
    expect(cache.invalidateGatewayCache).toHaveBeenCalledTimes(1);
    expect(cache.invalidateGatewayCache).toHaveBeenCalledWith("v1");
  });

  it("on a failure: no toast, nothing stale, the gateway not told", async () => {
    gateway.unpair.mockRejectedValue(new GatewaySourceError("failed"));
    const { client, wrapper } = setup();
    seed(client);
    const { result } = renderHook(() => useUnpairSource("v1"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync("bitwarden").catch(() => undefined);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expectThisVaultStale(client, false);
    expectOthersFresh(client);
    expect(cache.invalidateGatewayCache).not.toHaveBeenCalled();
  });
});
