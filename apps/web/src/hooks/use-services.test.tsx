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
  Service,
  ServicePermissions,
  NewKey,
  PermissionsWrite,
} from "@/lib/api/v2-services";
import {
  aSummary,
  permissionsAt,
} from "@/lib/screens/services/service-fixtures";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  list: vi.fn<
    (
      vaultId: string,
      options?: { cursor?: string | null; kind?: string },
    ) => Promise<V2Page<Service>>
  >(),
  get: vi.fn<(id: string) => Promise<Service>>(),
  permissions: vi.fn<(id: string) => Promise<ServicePermissions>>(),
  putPermissions:
    vi.fn<
      (id: string, write: PermissionsWrite) => Promise<ServicePermissions>
    >(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  create:
    vi.fn<
      (vaultId: string, key: NewKey, idempotencyKey: string) => Promise<Service>
    >(),
  setPlainHttp: vi.fn<(id: string, allow: boolean) => Promise<Service>>(),
  setEnabled: vi.fn<(id: string, enabled: boolean) => Promise<Service>>(),
  replaceValue:
    vi.fn<(id: string, value: string, version: number) => Promise<Service>>(),
}));
vi.mock("@/lib/api/v2-services", () => api);

const {
  useCreateService,
  useDeleteService,
  useService,
  useServicePermissions,
  useReplaceServiceValue,
  useSaveServicePermissions,
  useSetServicePlainHttp,
  useTurnOnService,
  useEveryVaultApp,
  useVaultServices,
} = await import("./use-services");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const SERVICE: Service = {
  id: "svc1",
  vaultId: "v1",
  source: null,
  keyPermissions: null,
  kind: "api_key",
  name: "Stripe test key",
  app: null,
  hosts: ["api.stripe.com"],
  state: "ready",
  permissionSummary: aSummary(),
  allowPlainHttp: false,
  createdAt: "2026-11-02T10:00:00.000Z",
  rotatedAt: "2026-11-02T10:00:00.000Z",
  lastUsedAt: null,
  enabled: true,
  version: 0,
  deletedAt: null,
  purgeAt: null,
};
const PERMISSIONS: ServicePermissions = permissionsAt("allow");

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
  "services list v1": [...k().services.list("v1"), null],
  "services list v2": [...k().services.list("v2"), "c2"],
  "service svc1": k().services.detail("svc1"),
  "service svc9": k().services.detail("svc9"),
  "permissions svc1": k().permissions.detail("svc1"),
  "permissions svc9": k().permissions.detail("svc9"),
  "vaults list": k().vaults.list("", null),
  "vault v1": k().vaults.detail("v1"),
  "vault picker": k().vaults.picker(""),
  me: queryKeys.me(),
  "sessions list": k().agentSessions.list("v1", "live", "", null),
});

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("the service reads", () => {
  it("a vault's services: pending, then the page, under the vault's list key", async () => {
    api.list.mockResolvedValue({ data: [SERVICE], nextCursor: "c2" });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useVaultServices("v1", null), {
      wrapper,
    });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.nextCursor).toBe("c2");
    expect(api.list).toHaveBeenCalledWith("v1", { cursor: null });
    expect(
      client.getQueryData([...queryKeys.v2.services.list("v1"), null]),
    ).toEqual({ data: [SERVICE], nextCursor: "c2" });
  });

  it("keeps the last page of the same vault while the next loads", async () => {
    api.list.mockResolvedValueOnce({ data: [SERVICE], nextCursor: "c2" });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ vaultId, cursor }: { vaultId: string; cursor: string | null }) =>
        useVaultServices(vaultId, cursor),
      {
        wrapper,
        initialProps: { vaultId: "v1", cursor: null as string | null },
      },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    api.list.mockReturnValue(new Promise(() => {}));
    rerender({ vaultId: "v1", cursor: "c2" });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data?.data).toEqual([SERVICE]);
  });

  // Another vault's rows on this vault's page would be a wrong answer, not
  // a slow one.
  it("never shows another vault's rows while a vault loads", async () => {
    api.list.mockResolvedValueOnce({ data: [SERVICE], nextCursor: null });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ vaultId }: { vaultId: string }) => useVaultServices(vaultId, null),
      { wrapper, initialProps: { vaultId: "v1" } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    api.list.mockReturnValue(new Promise(() => {}));
    rerender({ vaultId: "v2" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPlaceholderData).toBe(false);
    expect(result.current.isPending).toBe(true);
  });

  it("a service and its permissions land under their own keys", async () => {
    api.get.mockResolvedValue(SERVICE);
    api.permissions.mockResolvedValue(PERMISSIONS);
    const { client, wrapper } = setup();
    const service = renderHook(() => useService("svc1"), { wrapper });
    const perms = renderHook(() => useServicePermissions("svc1"), { wrapper });
    await waitFor(() => expect(service.result.current.isSuccess).toBe(true));
    await waitFor(() => expect(perms.result.current.isSuccess).toBe(true));
    expect(client.getQueryData(queryKeys.v2.services.detail("svc1"))).toEqual(
      SERVICE,
    );
    expect(
      client.getQueryData(queryKeys.v2.permissions.detail("svc1")),
    ).toEqual(PERMISSIONS);
  });

  it.each([403, 404, 400, 422])(
    "a %i is not asked for a second time",
    async (status) => {
      api.get.mockRejectedValue(refusal(status));
      const { wrapper } = setup();
      const { result } = renderHook(() => useService("svc1"), { wrapper });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(api.get).toHaveBeenCalledTimes(1);
      expect(result.current.error).toMatchObject({ status });
    },
  );

  it("a server error is tried once more, and no more", async () => {
    api.get.mockRejectedValue(refusal(503));
    const { wrapper } = setup();
    const { result } = renderHook(() => useService("svc1"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  // An agent's connect link reads it: an app it misses would be connected
  // a second time.
  it("every app of a vault: page after page, to the last", async () => {
    const app = (id: string): Service => ({ ...SERVICE, id, kind: "app" });
    api.list
      .mockResolvedValueOnce({ data: [app("a1")], nextCursor: "c2" })
      .mockResolvedValueOnce({ data: [app("a2")], nextCursor: "c3" })
      .mockResolvedValueOnce({ data: [app("a3")], nextCursor: null });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useEveryVaultApp("v1"), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.map((s) => s.id)).toEqual(["a1", "a2", "a3"]);
    expect(api.list.mock.calls).toEqual([
      ["v1", { cursor: null, kind: "app" }],
      ["v1", { cursor: "c2", kind: "app" }],
      ["v1", { cursor: "c3", kind: "app" }],
    ]);
    // Under the vault's list, so every service write asks for it again.
    expect(
      client.getQueryData(queryKeys.v2.services.everyApp("v1")),
    ).toHaveLength(3);
  });
});

describe("the service writes", () => {
  it("an add sends the key once, stores the API's answer, and asks again for the lists and the vaults", async () => {
    const made = { ...SERVICE, id: "svc7", name: "Stripe live key" };
    api.create.mockResolvedValue(made);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useCreateService(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync(NEW_KEY),
    );
    expect(stale).toEqual([
      "services list v1",
      "services list v2",
      "vault picker",
      "vault v1",
      "vaults list",
    ]);
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create).toHaveBeenCalledWith("v1", NEW_KEY.key, "idem-1");
    expect(client.getQueryData(queryKeys.v2.services.detail("svc7"))).toEqual(
      made,
    );
    expect(toast.success).toHaveBeenCalledWith("Added to Engineering");
  });

  // The input of an add holds the key. Nothing keeps it once the call is
  // done: not the query cache, and not the list of finished writes.
  it("an add leaves the key's value in no cache", async () => {
    api.create.mockResolvedValue({ ...SERVICE, id: "svc7" });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useCreateService(), { wrapper });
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

  it("a delete asks again for the lists, the vaults and the session reads, never for a service", async () => {
    api.remove.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useDeleteService(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync("svc1"),
    );
    expect(stale).toEqual([
      "services list v1",
      "services list v2",
      "sessions list",
      "vault picker",
      "vault v1",
      "vaults list",
    ]);
    expect(toast.success).toHaveBeenCalledWith("Service deleted");
  });

  it("a save stores the API's answer and asks again for the services, whose rows summarize it", async () => {
    const saved: ServicePermissions = permissionsAt("ask");
    api.putPermissions.mockResolvedValue(saved);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useSaveServicePermissions(), {
      wrapper,
    });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync({
        id: "svc1",
        write: { service: "ask", tools: [] },
      }),
    );
    expect(stale).toEqual([
      "service svc1",
      "service svc9",
      "services list v1",
      "services list v2",
    ]);
    expect(
      client.getQueryData(queryKeys.v2.permissions.detail("svc1")),
    ).toEqual(saved);
    expect(api.putPermissions).toHaveBeenCalledWith("svc1", {
      service: "ask",
      tools: [],
    });
    expect(toast.success).toHaveBeenCalledWith("Permissions saved");
  });

  it("plain http and a new value store the API's answer and ask again for the service reads only", async () => {
    api.setPlainHttp.mockResolvedValue({ ...SERVICE, allowPlainHttp: true });
    api.replaceValue.mockResolvedValue({ ...SERVICE, version: 1 });
    const { client, wrapper } = setup();
    const plain = renderHook(() => useSetServicePlainHttp(), { wrapper });
    const value = renderHook(() => useReplaceServiceValue(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), async () => {
      await plain.result.current.mutateAsync({
        id: "svc1",
        allowPlainHttp: true,
      });
      await value.result.current.mutateAsync({
        id: "svc1",
        value: { value: PLANTED },
        version: 0,
      });
    });
    expect(stale).toEqual([
      "service svc1",
      "service svc9",
      "services list v1",
      "services list v2",
    ]);
    expect(client.getQueryData(queryKeys.v2.services.detail("svc1"))).toEqual({
      ...SERVICE,
      version: 1,
    });
  });

  // The connect link's "Turn on" button: the service comes back for agent
  // sessions, and the link's reads ask again, so it ends on "connected".
  it("turning a service on stores the API's answer and asks again for the service reads only", async () => {
    api.setEnabled.mockResolvedValue({ ...SERVICE, enabled: true });
    const { client, wrapper } = setup();
    const turnOn = renderHook(() => useTurnOnService(), { wrapper });
    const stale = await staleAfter(
      client,
      { ...SEEDED(), "every app v1": k().services.everyApp("v1") },
      () => turnOn.result.current.mutateAsync({ id: "svc1" }),
    );
    expect(api.setEnabled).toHaveBeenCalledWith("svc1", true);
    expect(stale).toEqual([
      "every app v1",
      "service svc1",
      "service svc9",
      "services list v1",
      "services list v2",
    ]);
    expect(client.getQueryData(queryKeys.v2.services.detail("svc1"))).toEqual({
      ...SERVICE,
      enabled: true,
    });
  });

  // The refusal is shown where the write was made. A toast would say it
  // twice, and in the API's words.
  it("a refused write changes no cache and toasts nothing", async () => {
    api.remove.mockRejectedValue(refusal(403));
    api.putPermissions.mockRejectedValue(refusal(422));
    api.create.mockRejectedValue(refusal(409));
    const { client, wrapper } = setup();
    const del = renderHook(() => useDeleteService(), { wrapper });
    const save = renderHook(() => useSaveServicePermissions(), { wrapper });
    const add = renderHook(() => useCreateService(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), async () => {
      await del.result.current.mutateAsync("svc1").catch(() => undefined);
      await save.result.current
        .mutateAsync({ id: "svc1", write: { service: "ask", tools: [] } })
        .catch(() => undefined);
      await add.result.current.mutateAsync(NEW_KEY).catch(() => undefined);
    });
    expect(stale).toEqual([]);
    expect(
      client.getQueryData(queryKeys.v2.permissions.detail("svc1")),
    ).toEqual({
      seeded: 1,
    });
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
