// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  focusManager,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2Page } from "@/lib/api/v2-client";
import type {
  EntriesQuery,
  SourceConnectInput,
  SourceDetails,
  SourceEntry,
  VaultSource,
} from "@/lib/api/v2-sources";
import type { Vault } from "@/lib/api/v2-vaults";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<VaultSource>>>(),
  get: vi.fn<(id: string) => Promise<SourceDetails>>(),
  connect:
    vi.fn<
      (vaultId: string, input: SourceConnectInput) => Promise<VaultSource>
    >(),
  disconnect: vi.fn<(id: string) => Promise<void>>(),
  entries:
    vi.fn<(id: string, query?: EntriesQuery) => Promise<V2Page<SourceEntry>>>(),
  check: vi.fn<(id: string, ref: string) => Promise<{ found: true }>>(),
}));
vi.mock("@/lib/api/v2-sources", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-sources")>()),
  ...api,
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const {
  useCheckSource,
  useConnectSource,
  useDisconnectSource,
  usePickableSources,
  useSourceEntries,
  useSources,
} = await import("./use-sources");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

const TOKEN = "ops_planted-service-account-token-0123456789";

const source = (provider: string): VaultSource => ({
  id: `src-${provider}`,
  provider,
  name: null,
  status: "paired",
  capabilities: { browse: provider === "onepassword", search: false },
  usedBy: 0,
  sessionsCanList: false,
  lastConnectedAt: null,
  createdAt: "2026-11-04T10:00:00.000Z",
});

const refusal = (status: number, issue?: string) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: issue ? [{ field: "ref", issue, message: "no" }] : [],
    requestId: "req-1",
  });

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

const k = () => queryKeys.v2;

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  vaultsApi.get.mockReset();
});

describe("useSources", () => {
  it("holds the vault's one page under that vault's key", async () => {
    api.list.mockResolvedValue({
      data: [source("bitwarden")],
      nextCursor: null,
    });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useSources("v1"), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.list).toHaveBeenCalledWith("v1");
    expect(client.getQueryData(k().sources.list("v1"))).toEqual([
      source("bitwarden"),
    ]);
  });

  it("asks nothing while it is held back", () => {
    const { wrapper } = setup();
    renderHook(() => useSources("v1", { enabled: false }), { wrapper });
    expect(api.list).not.toHaveBeenCalled();
  });
});

describe("usePickableSources", () => {
  it("gives a manager the vault's known sources", async () => {
    vaultsApi.get.mockResolvedValue(aVault({ id: "v1", canManage: true }));
    api.list.mockResolvedValue({
      data: [source("onepassword"), source("hashicorp")],
      nextCursor: null,
    });
    const { wrapper } = setup();
    const { result } = renderHook(() => usePickableSources("v1"), {
      wrapper,
    });
    // A provider this build has no picker for is left out.
    await waitFor(() =>
      expect(result.current).toEqual([source("onepassword")]),
    );
  });

  it("gives none, and reads none, to a person who cannot manage the vault", async () => {
    vaultsApi.get.mockResolvedValue(aVault({ id: "v1", canManage: false }));
    const { wrapper } = setup();
    const { result } = renderHook(() => usePickableSources("v1"), {
      wrapper,
    });
    await waitFor(() => expect(vaultsApi.get).toHaveBeenCalled());
    expect(result.current).toEqual([]);
    expect(api.list).not.toHaveBeenCalled();
  });

  it("gives none, and reads nothing, with no vault", () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => usePickableSources(undefined), {
      wrapper,
    });
    expect(result.current).toEqual([]);
    expect(vaultsApi.get).not.toHaveBeenCalled();
  });
});

describe("useSourceEntries", () => {
  it("asks under the parent by the search, and pages on", async () => {
    const entry = (id: string): SourceEntry => ({
      id,
      kind: "item",
      name: id,
      detail: "Login",
      ref: null,
    });
    api.entries
      .mockResolvedValueOnce({ data: [entry("a")], nextCursor: "c2" })
      .mockResolvedValueOnce({ data: [entry("b")], nextCursor: null });
    const { wrapper } = setup();
    const { result } = renderHook(
      () => useSourceEntries("v1", "s1", { parent: "vault-1", search: "op" }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    expect(api.entries).toHaveBeenCalledWith("s1", {
      parent: "vault-1",
      search: "op",
      cursor: undefined,
    });
    await act(() => result.current.fetchNextPage());
    expect(api.entries).toHaveBeenLastCalledWith("s1", {
      parent: "vault-1",
      search: "op",
      cursor: "c2",
    });
    await waitFor(() =>
      expect(
        result.current.data?.pages.flatMap((p) => p.data).map((e) => e.id),
      ).toEqual(["a", "b"]),
    );
  });

  it("never asks twice on its own, so a person approves once", async () => {
    api.entries.mockRejectedValue(refusal(503));
    const { wrapper } = setup();
    const { result } = renderHook(
      () => useSourceEntries("v1", "s1", { parent: null, search: "x.com" }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.entries).toHaveBeenCalledTimes(1);
  });

  it("asks again neither on coming back to the tab nor on going back to a level", async () => {
    api.entries.mockResolvedValue({ data: [], nextCursor: null });
    const { wrapper } = setup();
    const useRead = () =>
      useSourceEntries("v1", "s1", { parent: null, search: "x.com" });
    const first = renderHook(useRead, { wrapper });
    await waitFor(() => expect(first.result.current.isSuccess).toBe(true));
    // The person was away approving in Bitwarden, and comes back.
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    first.unmount();
    // A level seen a moment ago, opened again.
    const again = renderHook(useRead, { wrapper });
    expect(again.result.current.isSuccess).toBe(true);
    focusManager.setFocused(undefined);
    expect(api.entries).toHaveBeenCalledTimes(1);
  });
});

describe("writes", () => {
  it("connects, keeps what was typed nowhere, and reads only this vault again", async () => {
    api.connect.mockResolvedValue(source("onepassword"));
    const { client, wrapper } = setup();
    client.setQueryData(k().sources.list("v1"), []);
    client.setQueryData(k().sources.list("v2"), []);
    const { result } = renderHook(() => useConnectSource("v1"), { wrapper });
    await act(() =>
      result.current.mutateAsync({
        provider: "onepassword",
        serviceAccountToken: TOKEN,
      }),
    );
    expect(client.getQueryState(k().sources.list("v1"))?.isInvalidated).toBe(
      true,
    );
    expect(client.getQueryState(k().sources.list("v2"))?.isInvalidated).toBe(
      false,
    );
    act(() => result.current.reset());
    await waitFor(() =>
      expect(
        JSON.stringify(
          client
            .getMutationCache()
            .getAll()
            .map((m) => m.state),
        ),
      ).not.toContain(TOKEN),
    );
  });

  it("disconnects by the source's id", async () => {
    api.disconnect.mockResolvedValue(undefined);
    const { wrapper } = setup();
    const { result } = renderHook(() => useDisconnectSource("v1"), {
      wrapper,
    });
    await act(() => result.current.mutateAsync(source("bitwarden")));
    expect(api.disconnect).toHaveBeenCalledWith("src-bitwarden");
  });

  it.each([
    [null, "found"],
    [refusal(422, "not_found"), "not_found"],
    [refusal(422, "not_header_safe"), "not_header_safe"],
    [refusal(409, "not_connected"), "not_connected"],
    [refusal(429), "rate_limited"],
    [refusal(503), "unavailable"],
  ] as const)("a check answered %o reads %s", async (error, result) => {
    if (error) api.check.mockRejectedValue(error);
    else api.check.mockResolvedValue({ found: true });
    const { wrapper } = setup();
    const hook = renderHook(() => useCheckSource("s1"), { wrapper });
    await expect(hook.result.current.mutateAsync("op://v/i/f")).resolves.toBe(
      result,
    );
    expect(api.check).toHaveBeenCalledWith("s1", "op://v/i/f");
  });
});
