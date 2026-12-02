// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  type QueryKey,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2Page } from "@/lib/api/v2-client";
import type {
  Item,
  ItemPermissions,
  NewKey,
  PermissionsWrite,
} from "@/lib/api/v2-items";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  list: vi.fn<
    (vaultId: string, cursor?: string | null) => Promise<V2Page<Item>>
  >(),
  get: vi.fn<(id: string) => Promise<Item>>(),
  permissions: vi.fn<(id: string) => Promise<ItemPermissions>>(),
  putPermissions:
    vi.fn<(id: string, write: PermissionsWrite) => Promise<ItemPermissions>>(),
  move: vi.fn<(id: string, vaultId: string) => Promise<Item>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  create:
    vi.fn<
      (vaultId: string, key: NewKey, idempotencyKey: string) => Promise<Item>
    >(),
  setPlainHttp: vi.fn<(id: string, allow: boolean) => Promise<Item>>(),
  replaceValue:
    vi.fn<(id: string, value: string, version: number) => Promise<Item>>(),
}));
vi.mock("@/lib/api/v2-items", () => api);

const flush = vi.hoisted(() =>
  vi.fn<(vaultId?: string) => Promise<void>>(async () => undefined),
);
vi.mock("@/lib/api/cache", () => ({ invalidateGatewayCache: flush }));

const {
  useCreateItem,
  useDeleteItem,
  useItem,
  useItemPermissions,
  useMoveItem,
  useReplaceItemValue,
  useSaveItemPermissions,
  useSetItemPlainHttp,
  useVaultItems,
} = await import("./use-items");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const ITEM: Item = {
  id: "i1",
  vaultId: "v1",
  kind: "api_key",
  name: "Stripe test key",
  service: null,
  hosts: ["api.stripe.com"],
  state: "ready",
  permissionSummary: { item: "allow", allow: 0, ask: 0, never: 0 },
  allowPlainHttp: false,
  createdAt: "2026-11-02T10:00:00.000Z",
  rotatedAt: "2026-11-02T10:00:00.000Z",
  lastUsedAt: null,
  enabled: true,
  version: 0,
  deletedAt: null,
  purgeAt: null,
};
const PERMISSIONS: ItemPermissions = { item: "allow", tools: [] };

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: "req-1",
  });

const setup = () => {
  // The app's own retry default (one more try) is left out on purpose: the
  // hooks set their own rule, and these tests check it.
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

/** Seeds one query per key, and says which are stale after `act`. */
const staleAfter = async (
  client: QueryClient,
  keys: Record<string, QueryKey>,
  act: () => Promise<unknown>,
) => {
  for (const key of Object.values(keys))
    client.setQueryData(key, { seeded: 1 });
  await act();
  return Object.entries(keys)
    .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
    .map(([name]) => name)
    .sort();
};

const k = () => queryKeys.v2;

const PLANTED = "sk_test_planted_0123456789";
const NEW_KEY = {
  vaultId: "v1",
  vaultName: "Engineering",
  idempotencyKey: "idem-1",
  key: {
    kind: "api_key" as const,
    name: "Stripe live key",
    value: PLANTED,
    hostPattern: "api.stripe.com",
    injectionConfig: { headerName: "Authorization" },
  },
};
const SEEDED = () => ({
  "items list v1": [...k().items.list("v1"), null],
  "items list v2": [...k().items.list("v2"), "c2"],
  "item i1": k().items.detail("i1"),
  "item i9": k().items.detail("i9"),
  "permissions i1": k().permissions.detail("i1"),
  "permissions i9": k().permissions.detail("i9"),
  "vaults list": k().vaults.list("", null),
  "vault v1": k().vaults.detail("v1"),
  "vault picker": k().vaults.picker(""),
  me: queryKeys.me(),
  "agents list": k().agents.list("v1", "", null),
});

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  flush.mockClear();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("the item reads", () => {
  it("a vault's items: pending, then the page, under the vault's list key", async () => {
    api.list.mockResolvedValue({ data: [ITEM], nextCursor: "c2" });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useVaultItems("v1", null), { wrapper });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.nextCursor).toBe("c2");
    expect(api.list).toHaveBeenCalledWith("v1", null);
    expect(
      client.getQueryData([...queryKeys.v2.items.list("v1"), null]),
    ).toEqual({ data: [ITEM], nextCursor: "c2" });
  });

  it("keeps the last page of the same vault while the next loads", async () => {
    api.list.mockResolvedValueOnce({ data: [ITEM], nextCursor: "c2" });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ vaultId, cursor }: { vaultId: string; cursor: string | null }) =>
        useVaultItems(vaultId, cursor),
      {
        wrapper,
        initialProps: { vaultId: "v1", cursor: null as string | null },
      },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    api.list.mockReturnValue(new Promise(() => {}));
    rerender({ vaultId: "v1", cursor: "c2" });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data?.data).toEqual([ITEM]);
  });

  // Another vault's rows on this vault's page would be a wrong answer, not
  // a slow one.
  it("never shows another vault's rows while a vault loads", async () => {
    api.list.mockResolvedValueOnce({ data: [ITEM], nextCursor: null });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ vaultId }: { vaultId: string }) => useVaultItems(vaultId, null),
      { wrapper, initialProps: { vaultId: "v1" } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    api.list.mockReturnValue(new Promise(() => {}));
    rerender({ vaultId: "v2" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.isPending).toBe(true);
  });

  it("an item and its permissions land under their own keys", async () => {
    api.get.mockResolvedValue(ITEM);
    api.permissions.mockResolvedValue(PERMISSIONS);
    const { client, wrapper } = setup();
    const item = renderHook(() => useItem("i1"), { wrapper });
    const perms = renderHook(() => useItemPermissions("i1"), { wrapper });
    await waitFor(() => expect(item.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(perms.result.current.isSuccess).toBe(true));
    expect(client.getQueryData(queryKeys.v2.items.detail("i1"))).toEqual(ITEM);
    expect(client.getQueryData(queryKeys.v2.permissions.detail("i1"))).toEqual(
      PERMISSIONS,
    );
  });

  it.each([403, 404, 400, 422])(
    "a %i is not asked for a second time",
    async (status) => {
      api.get.mockRejectedValue(refusal(status));
      const { wrapper } = setup();
      const { result } = renderHook(() => useItem("i1"), { wrapper });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(api.get).toHaveBeenCalledTimes(1);
      expect(result.current.error).toMatchObject({ status });
    },
  );

  it("a server error is tried once more, and no more", async () => {
    api.get.mockRejectedValue(refusal(503));
    const { wrapper } = setup();
    const { result } = renderHook(() => useItem("i1"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.get).toHaveBeenCalledTimes(2);
  });
});

describe("the item writes", () => {
  it("an add sends the key once, stores the API's answer, and asks again for the lists and the vaults", async () => {
    const made = { ...ITEM, id: "i7", name: "Stripe live key" };
    api.create.mockResolvedValue(made);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useCreateItem(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync(NEW_KEY),
    );
    expect(stale).toEqual([
      "items list v1",
      "items list v2",
      "vault picker",
      "vault v1",
      "vaults list",
    ]);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledWith("v1", NEW_KEY.key, "idem-1");
    expect(client.getQueryData(queryKeys.v2.items.detail("i7"))).toEqual(made);
    expect(toast.success).toHaveBeenCalledWith("Added to Engineering");
  });

  // The input of an add holds the key. Nothing keeps it once the call is
  // done: not the query cache, and not the list of finished writes.
  it("an add leaves the key's value in no cache", async () => {
    api.create.mockResolvedValue({ ...ITEM, id: "i7" });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useCreateItem(), { wrapper });
    await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync(NEW_KEY),
    );
    const queries = () =>
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => [query.queryKey, query.state.data]),
      );
    const writes = () =>
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map((mutation) => mutation.state.variables),
      );
    expect(queries()).not.toContain(PLANTED);
    // The positive control: while the hook still shows the finished call,
    // its input is there to be found.
    expect(writes()).toContain(PLANTED);
    act(() => result.current.reset());
    await waitFor(() => expect(writes()).not.toContain(PLANTED));
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(queries()).not.toContain(PLANTED);
  });

  it("a move asks again for every item list, item, permission and vault, and nothing else", async () => {
    const moved = { ...ITEM, vaultId: "v2" };
    api.move.mockResolvedValue(moved);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useMoveItem(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync({ id: "i1", vaultId: "v2" }),
    );
    expect(stale).toEqual([
      "item i1",
      "item i9",
      "items list v1",
      "items list v2",
      "permissions i1",
      "permissions i9",
      "vault picker",
      "vault v1",
      "vaults list",
    ]);
    expect(api.move).toHaveBeenCalledWith("i1", "v2");
    expect(toast.success).toHaveBeenCalledWith("Item moved");
  });

  it("a delete asks again for the lists and the vaults, never for an item", async () => {
    api.remove.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useDeleteItem(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync("i1"),
    );
    expect(stale).toEqual([
      "items list v1",
      "items list v2",
      "vault picker",
      "vault v1",
      "vaults list",
    ]);
    expect(toast.success).toHaveBeenCalledWith("Item deleted");
  });

  it("a save stores the API's answer and asks again for the items, whose rows summarize it", async () => {
    const saved: ItemPermissions = { item: "ask", tools: [] };
    api.putPermissions.mockResolvedValue(saved);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useSaveItemPermissions(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync({
        id: "i1",
        write: { item: "ask", tools: [] },
      }),
    );
    expect(stale).toEqual([
      "item i1",
      "item i9",
      "items list v1",
      "items list v2",
    ]);
    expect(client.getQueryData(queryKeys.v2.permissions.detail("i1"))).toEqual(
      saved,
    );
    expect(api.putPermissions).toHaveBeenCalledWith("i1", {
      item: "ask",
      tools: [],
    });
    expect(toast.success).toHaveBeenCalledWith("Permissions saved");
  });

  // A 3.0 page URL has no workspace in it, so the flush must name the vault.
  it("plain http and a new value flush the item's own vault", async () => {
    api.setPlainHttp.mockResolvedValue({ ...ITEM, allowPlainHttp: true });
    api.replaceValue.mockResolvedValue({ ...ITEM, version: 1 });
    const { wrapper } = setup();
    const plain = renderHook(() => useSetItemPlainHttp(), { wrapper });
    const value = renderHook(() => useReplaceItemValue(), { wrapper });
    await plain.result.current.mutateAsync({ id: "i1", allowPlainHttp: true });
    await value.result.current.mutateAsync({
      id: "i1",
      value: PLANTED,
      version: 0,
    });
    expect(flush.mock.calls).toEqual([["v1"], ["v1"]]);
  });

  // The refusal is shown where the write was made. A toast would say it
  // twice, and in the API's words.
  it("a refused write changes no cache and toasts nothing", async () => {
    api.move.mockRejectedValue(refusal(409));
    api.remove.mockRejectedValue(refusal(403));
    api.putPermissions.mockRejectedValue(refusal(422));
    api.create.mockRejectedValue(refusal(409));
    const { client, wrapper } = setup();
    const move = renderHook(() => useMoveItem(), { wrapper });
    const del = renderHook(() => useDeleteItem(), { wrapper });
    const save = renderHook(() => useSaveItemPermissions(), { wrapper });
    const add = renderHook(() => useCreateItem(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), async () => {
      await move.result.current
        .mutateAsync({ id: "i1", vaultId: "v2" })
        .catch(() => undefined);
      await del.result.current.mutateAsync("i1").catch(() => undefined);
      await save.result.current
        .mutateAsync({ id: "i1", write: { item: "ask", tools: [] } })
        .catch(() => undefined);
      await add.result.current.mutateAsync(NEW_KEY).catch(() => undefined);
    });
    expect(stale).toEqual([]);
    expect(client.getQueryData(queryKeys.v2.permissions.detail("i1"))).toEqual({
      seeded: 1,
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
