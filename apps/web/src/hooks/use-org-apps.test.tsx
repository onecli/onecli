// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2Page } from "@/lib/api/v2-client";
import type {
  OrgApp,
  OrgAppFields,
  OrgAppSummary,
} from "@/lib/api/v2-org-apps";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<OrgAppSummary>>>(),
  read: vi.fn<(provider: string) => Promise<OrgApp>>(),
  save: vi.fn<(provider: string, fields: OrgAppFields) => Promise<OrgApp>>(),
  remove: vi.fn<(provider: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-org-apps", () => api);

const gateway = vi.hoisted(() => ({
  invalidateGatewayCache: vi.fn<() => Promise<void>>(),
}));
vi.mock("@/lib/api/cache", () => gateway);

const { useOrgApp, useOrgApps, useRemoveOrgApp, useSaveOrgApp } =
  await import("./use-org-apps");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const summary = (provider: string): OrgAppSummary => ({
  provider,
  name: provider,
  icon: `/icons/${provider}.svg`,
  darkIcon: null,
  group: null,
  hint: null,
  fields: [],
  configured: false,
  enabled: false,
  hasClientSecret: false,
  serverApp: true,
});

const app = (provider: string): OrgApp => ({
  provider,
  configured: true,
  enabled: true,
  settings: { clientId: "Iv1.abc" },
  hasClientSecret: true,
  dependents: { orgConnections: 1, workspaceConnections: 2 },
});

const PLANTED = "planted-client-secret-0123456789";
const TYPED: OrgAppFields = { clientId: "Iv1.abc", clientSecret: PLANTED };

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

/** Seeds the keys a save or a removal may and may not touch. */
const seed = (client: QueryClient) => {
  client.setQueryData(k().orgApps.list(), { seeded: 1 });
  client.setQueryData(k().orgApps.detail("github"), { seeded: 1 });
  client.setQueryData(k().orgApps.detail("slack"), { seeded: 1 });
  client.setQueryData(k().apps.list(null), { seeded: 1 });
  client.setQueryData(k().apps.list("v1"), { seeded: 1 });
  client.setQueryData(k().apiKeys.list(), { seeded: 1 });
  client.setQueryData(k().vaults.list("", null), { seeded: 1 });
  client.setQueryData(queryKeys.me(), { seeded: 1 });
};

const stale = (client: QueryClient, key: readonly unknown[]) =>
  client.getQueryState(key)?.isInvalidated;

const expectAppsStale = (client: QueryClient, is: boolean) => {
  expect(stale(client, k().orgApps.list())).toBe(is);
  expect(stale(client, k().orgApps.detail("github"))).toBe(is);
  expect(stale(client, k().orgApps.detail("slack"))).toBe(is);
  expect(stale(client, k().apps.list(null))).toBe(is);
  expect(stale(client, k().apps.list("v1"))).toBe(is);
};

const expectOthersFresh = (client: QueryClient) => {
  expect(stale(client, k().apiKeys.list())).toBe(false);
  expect(stale(client, k().vaults.list("", null))).toBe(false);
  expect(stale(client, queryKeys.me())).toBe(false);
};

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  gateway.invalidateGatewayCache.mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("useOrgApps", () => {
  it("is pending, then holds the apps of the one page under the list key", async () => {
    api.list.mockResolvedValue({
      data: [summary("github"), summary("slack")],
      nextCursor: null,
    });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useOrgApps(), { wrapper });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(result.current.data).toEqual([summary("github"), summary("slack")]);
    expect(client.getQueryState(k().orgApps.list())?.status).toBe("success");
  });

  it("holds an empty list as a list", async () => {
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    const { wrapper } = setup();
    const { result } = renderHook(() => useOrgApps(), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual([]);
  });

  it("asks nothing while it is held back, and asks once it is let go", async () => {
    api.list.mockResolvedValue({ data: [summary("github")], nextCursor: null });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useOrgApps({ enabled }),
      { wrapper, initialProps: { enabled: false } },
    );
    expect(result.current.fetchStatus).toBe("idle");
    expect(result.current.data).toBeUndefined();
    expect(api.list).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("does not ask again after a refusal", async () => {
    api.list.mockRejectedValue(refusal(403));
    const { wrapper } = setup();
    const { result } = renderHook(() => useOrgApps(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("asks once more after a server error", async () => {
    api.list.mockRejectedValue(refusal(500));
    const { wrapper } = setup();
    const { result } = renderHook(() => useOrgApps(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});

describe("useOrgApp", () => {
  it("reads the app it was given, under that app's own key", async () => {
    api.read.mockImplementation(async (provider) => app(provider));
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useOrgApp("github"), { wrapper });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.read.mock.calls).toEqual([["github"]]);
    expect(result.current.data).toEqual(app("github"));
    expect(client.getQueryState(k().orgApps.detail("github"))?.status).toBe(
      "success",
    );
    expect(client.getQueryState(k().orgApps.detail("slack"))).toBeUndefined();
  });

  it("does not ask again after a refusal", async () => {
    api.read.mockRejectedValue(refusal(404));
    const { wrapper } = setup();
    const { result } = renderHook(() => useOrgApp("github"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.read).toHaveBeenCalledTimes(1);
  });

  it("asks once more after a server error", async () => {
    api.read.mockRejectedValue(refusal(503));
    const { wrapper } = setup();
    const { result } = renderHook(() => useOrgApp("github"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.read).toHaveBeenCalledTimes(2);
  });
});

describe("useSaveOrgApp", () => {
  it("saves the fields for its app, says so and returns the answer", async () => {
    api.save.mockResolvedValue(app("github"));
    const { wrapper } = setup();
    const { result } = renderHook(() => useSaveOrgApp("github"), { wrapper });
    let saved: OrgApp | undefined;
    await act(async () => {
      saved = await result.current.mutateAsync(TYPED);
    });
    expect(api.save.mock.calls).toEqual([["github", TYPED]]);
    expect(saved).toEqual(app("github"));
    expect(toast.success).toHaveBeenCalledWith("OAuth app saved");
  });

  it("marks the own apps and the app catalogue stale, and nothing else", async () => {
    api.save.mockResolvedValue(app("github"));
    const { client, wrapper } = setup();
    seed(client);
    const { result } = renderHook(() => useSaveOrgApp("github"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(TYPED);
    });
    expectAppsStale(client, true);
    expectOthersFresh(client);
  });

  it("does not call the gateway: the API tells it", async () => {
    api.save.mockResolvedValue(app("github"));
    const { wrapper } = setup();
    const { result } = renderHook(() => useSaveOrgApp("github"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(TYPED);
    });
    expect(gateway.invalidateGatewayCache).not.toHaveBeenCalled();
  });

  // The no-value test: what was typed is the mutation's variable. Once the
  // form lets go of the finished call, the client holds it nowhere.
  it("keeps the typed secret nowhere once the call is let go", async () => {
    api.save.mockResolvedValue(app("github"));
    api.read.mockResolvedValue(app("github"));
    const { client, wrapper } = setup();
    const detail = renderHook(() => useOrgApp("github"), { wrapper });
    await waitFor(() => expect(detail.result.current.isSuccess).toBe(true));
    const { result } = renderHook(() => useSaveOrgApp("github"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(TYPED);
    });
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2));
    act(() => result.current.reset());
    await waitFor(() => expect(client.getMutationCache().getAll()).toEqual([]));
    expect(held(client)).toContain("Iv1.abc");
    expect(held(client)).not.toContain(PLANTED);
  });

  it("keeps the typed secret nowhere once its screen is gone", async () => {
    api.save.mockResolvedValue(app("github"));
    const { client, wrapper } = setup();
    const { result, unmount } = renderHook(() => useSaveOrgApp("github"), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync(TYPED);
    });
    unmount();
    await waitFor(() => expect(client.getMutationCache().getAll()).toEqual([]));
    expect(held(client)).not.toContain(PLANTED);
  });

  it("on a refusal: no toast, nothing marked stale, the error kept", async () => {
    api.save.mockRejectedValue(refusal(422));
    const { client, wrapper } = setup();
    seed(client);
    const { result } = renderHook(() => useSaveOrgApp("github"), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(TYPED).catch(() => undefined);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error).toBeInstanceOf(V2ApiError);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expectAppsStale(client, false);
    expect(gateway.invalidateGatewayCache).not.toHaveBeenCalled();
  });
});

describe("useRemoveOrgApp", () => {
  it("removes its own app, says so and marks the same keys stale", async () => {
    api.remove.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    seed(client);
    const { result } = renderHook(() => useRemoveOrgApp("github"), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync();
    });
    expect(api.remove.mock.calls).toEqual([["github"]]);
    expect(toast.success).toHaveBeenCalledWith("OAuth app removed");
    expectAppsStale(client, true);
    expectOthersFresh(client);
    expect(gateway.invalidateGatewayCache).not.toHaveBeenCalled();
  });

  it("on a refusal: no toast, nothing stale, the gateway not called", async () => {
    api.remove.mockRejectedValue(refusal(404));
    const { client, wrapper } = setup();
    seed(client);
    const { result } = renderHook(() => useRemoveOrgApp("github"), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync().catch(() => undefined);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expectAppsStale(client, false);
    expect(gateway.invalidateGatewayCache).not.toHaveBeenCalled();
  });
});
