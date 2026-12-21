// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  type QueryKey,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service, ServiceDetails } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const api = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<ServiceDetails>>(),
  listDeleted:
    vi.fn<
      (vaultId: string, cursor?: string | null) => Promise<V2Page<Service>>
    >(),
  renameService: vi.fn<(id: string, name: string) => Promise<Service>>(),
  restore: vi.fn<(id: string) => Promise<Service>>(),
  destroy: vi.fn<(id: string) => Promise<void>>(),
  replaceValue:
    vi.fn<(id: string, value: string, version: number) => Promise<Service>>(),
  create: vi.fn<() => Promise<Service>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-services", () => api);

const {
  connectedServiceQuery,
  useCreateService,
  useDeleteService,
  useDeletedServices,
  useDestroyService,
  useRenameService,
  useReplaceServiceValue,
  useRestoreService,
} = await import("./use-services");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const SERVICE = aService({ name: "Stripe test key" });

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

/** Seeds one query per key, and says which are stale after `run`. */
const staleAfter = async (
  client: QueryClient,
  keys: Record<string, QueryKey>,
  run: () => Promise<unknown>,
) => {
  for (const key of Object.values(keys))
    client.setQueryData(key, { seeded: 1 });
  await run();
  return Object.entries(keys)
    .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
    .map(([name]) => name)
    .sort();
};

const k = () => queryKeys.v2;
const SEEDED = () => ({
  "services list v1": k().services.page("v1", null),
  "services list v2": k().services.page("v2", "c2"),
  "services every v1": k().services.every("v1"),
  "services deleted v1": k().services.deleted("v1"),
  "service svc9": k().services.detail("svc9"),
  "permissions svc1": k().permissions.detail("svc1"),
  "vaults list": k().vaults.list("", null),
  "vault v1": k().vaults.detail("v1"),
  "sessions list": k().agentSessions.list("v1", "live", "", null),
});

const PLANTED = "sk_test_planted_0123456789";

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("a key's new value", () => {
  // The input of a replace holds the new value. Nothing keeps it once the
  // call is done: not the query cache, and not the list of finished writes.
  it("is kept in no cache once the call is let go", async () => {
    api.replaceValue.mockResolvedValue({ ...SERVICE, version: 1 });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useReplaceServiceValue(), { wrapper });
    await act(() =>
      result.current.mutateAsync({
        id: "svc1",
        value: { value: PLANTED },
        version: 0,
      }),
    );
    expect(api.replaceValue).toHaveBeenCalledWith(
      "svc1",
      { value: PLANTED },
      0,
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
    expect(toast.success).toHaveBeenCalledWith("Value replaced");
  });

  it("is kept nowhere after a refusal either", async () => {
    api.replaceValue.mockRejectedValue(
      new V2ApiError({
        status: 412,
        code: null,
        message: "no",
        details: [],
        requestId: "req-1",
      }),
    );
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useReplaceServiceValue(), { wrapper });
    await act(() =>
      result.current
        .mutateAsync({
          id: "svc1",
          value: { value: PLANTED },
          version: 0,
        })
        .catch(() => undefined),
    );
    act(() => result.current.reset());
    await waitFor(() =>
      expect(client.getMutationCache().getAll()).toHaveLength(0),
    );
    expect(toast.error).not.toHaveBeenCalled();
  });
});

describe("the other service writes", () => {
  it("a rename keeps what the read gave, asks again for the lists, and leaves the vaults alone", async () => {
    api.renameService.mockResolvedValue({ ...SERVICE, name: "Stripe live" });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useRenameService(), { wrapper });
    const details = { ...SERVICE, sentAs: "Authorization", addedBy: "Dana" };
    client.setQueryData(k().services.detail("svc1"), details);
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync({ id: "svc1", name: "Stripe live" }),
    );
    expect(stale).toEqual([
      "services deleted v1",
      "services every v1",
      "services list v1",
      "services list v2",
    ]);
    expect(client.getQueryData(k().services.detail("svc1"))).toEqual({
      ...details,
      name: "Stripe live",
    });
    expect(api.renameService).toHaveBeenCalledWith("svc1", "Stripe live");
    expect(toast.success).toHaveBeenCalledWith("Service renamed");
  });

  it("a rename of a service nothing read yet stores the answer", async () => {
    const renamed = { ...SERVICE, name: "Stripe live" };
    api.renameService.mockResolvedValue(renamed);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useRenameService(), { wrapper });
    await act(() =>
      result.current.mutateAsync({ id: "svc1", name: "Stripe live" }),
    );
    expect(client.getQueryData(k().services.detail("svc1"))).toEqual(renamed);
  });

  it("a restore stores the service and asks again for the services, the permissions and the vaults", async () => {
    api.restore.mockResolvedValue(SERVICE);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useRestoreService(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync("svc1"),
    );
    expect(stale).toEqual([
      "permissions svc1",
      "service svc9",
      "services deleted v1",
      "services every v1",
      "services list v1",
      "services list v2",
      "vault v1",
      "vaults list",
    ]);
    expect(client.getQueryData(k().services.detail("svc1"))).toEqual(SERVICE);
    expect(toast.success).toHaveBeenCalledWith("Stripe test key restored");
  });

  it("a delete forever asks again for the lists only: no count ever held it", async () => {
    api.destroy.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useDestroyService(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync("svc1"),
    );
    expect(stale).toEqual([
      "services deleted v1",
      "services every v1",
      "services list v1",
      "services list v2",
    ]);
    expect(api.destroy.mock.calls.map(([id]) => id)).toEqual(["svc1"]);
    expect(toast.success).toHaveBeenCalledWith("Service deleted forever");
  });
});

describe("a key write and the vaults' sources", () => {
  // Each vault's sources list counts the keys that read from a source, so
  // a key's write asks the lists again, and nothing else a source holds.
  const SOURCES = () => ({
    "sources list v1": k().sources.list("v1"),
    "sources list v2": k().sources.list("v2"),
    "source detail": k().sources.detail("v1", "src1"),
    "source entries": k().sources.entries("v1", "src1", null, ""),
  });
  const LISTS = ["sources list v1", "sources list v2"];

  it("a create asks again for the sources lists", async () => {
    api.create.mockResolvedValue(SERVICE);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useCreateService(), { wrapper });
    const stale = await staleAfter(client, SOURCES(), () =>
      result.current.mutateAsync({
        vaultId: "v1",
        vaultName: "Main",
        key: { kind: "llm_key", provider: "anthropic", value: PLANTED },
        idempotencyKey: "idem-1",
      }),
    );
    expect(stale).toEqual(LISTS);
  });

  it("a new value asks again for the sources lists", async () => {
    api.replaceValue.mockResolvedValue(SERVICE);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useReplaceServiceValue(), { wrapper });
    const stale = await staleAfter(client, SOURCES(), () =>
      result.current.mutateAsync({
        id: "svc1",
        value: { value: PLANTED },
        version: 0,
      }),
    );
    expect(stale).toEqual(LISTS);
  });

  it("a delete asks again for the sources lists", async () => {
    api.remove.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useDeleteService(), { wrapper });
    const stale = await staleAfter(client, SOURCES(), () =>
      result.current.mutateAsync("svc1"),
    );
    expect(stale).toEqual(LISTS);
  });

  it("a restore asks again for the sources lists", async () => {
    api.restore.mockResolvedValue(SERVICE);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useRestoreService(), { wrapper });
    const stale = await staleAfter(client, SOURCES(), () =>
      result.current.mutateAsync("svc1"),
    );
    expect(stale).toEqual(LISTS);
  });
});

describe("Recently deleted", () => {
  it("reads a page at a time, each Show more under the last", async () => {
    api.listDeleted
      .mockResolvedValueOnce({ data: [SERVICE], nextCursor: "c2" })
      .mockResolvedValueOnce({
        data: [aService({ id: "svc2" })],
        nextCursor: null,
      });
    const { wrapper } = setup();
    const { result } = renderHook(() => useDeletedServices("v1"), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.hasNextPage).toBe(true);
    await act(() => result.current.fetchNextPage());
    expect(api.listDeleted.mock.calls).toEqual([
      ["v1", null],
      ["v1", "c2"],
    ]);
    await waitFor(() =>
      expect(
        result.current.data?.pages.flatMap((page) =>
          page.data.map((service) => service.id),
        ),
      ).toEqual(["svc1", "svc2"]),
    );
    expect(result.current.hasNextPage).toBe(false);
  });

  it("asks nothing while its dialog is closed", () => {
    const { wrapper } = setup();
    const { result } = renderHook(
      () => useDeletedServices("v1", { enabled: false }),
      { wrapper },
    );
    expect(result.current.fetchStatus).toBe("idle");
    expect(api.listDeleted).not.toHaveBeenCalled();
  });
});

describe("the service an app connect just made", () => {
  it("is read by its id, and its arrival asks again for the lists and the vaults", async () => {
    api.get.mockResolvedValue(SERVICE);
    const { client, wrapper } = setup();
    const keys = SEEDED();
    for (const key of Object.values(keys))
      client.setQueryData(key, { seeded: 1 });
    const { result } = renderHook(
      () => useQuery(connectedServiceQuery(queryKeys, "svc1")),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.get).toHaveBeenCalledWith("svc1");
    expect(
      Object.entries(keys)
        .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
        .map(([name]) => name)
        .sort(),
    ).toEqual([
      "services deleted v1",
      "services every v1",
      "services list v1",
      "services list v2",
      "vault v1",
      "vaults list",
    ]);
  });
});
