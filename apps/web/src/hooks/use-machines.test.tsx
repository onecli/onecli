// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import { firstPage } from "@/lib/api/pagination";
import type { V2Page } from "@/lib/api/v2-client";
import type {
  AgentSessionListQuery,
  AgentSessionSummary,
} from "@/lib/api/v2-agent-sessions";
import { held } from "@/test/held";
import { staleAfter } from "@/test/stale-after";
import type {
  AuthKey,
  CreatedAuthKey,
  Machine,
  MachineChange,
  NewAuthKey,
  NewMachine,
} from "@/lib/api/v2-machines";

const where = vi.hoisted(() => ({ pathname: "/account" }));
vi.mock("next/navigation", () => ({ usePathname: () => where.pathname }));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  listOfVault:
    vi.fn<
      (vaultId: string, cursor?: string | null) => Promise<V2Page<Machine>>
    >(),
  get: vi.fn<(id: string) => Promise<Machine>>(),
  create:
    vi.fn<
      (vaultId: string, machine: NewMachine, key: string) => Promise<Machine>
    >(),
  change: vi.fn<(id: string, change: MachineChange) => Promise<Machine>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  listAuthKeys:
    vi.fn<(id: string, cursor?: string | null) => Promise<V2Page<AuthKey>>>(),
  createAuthKey:
    vi.fn<(id: string, authKey: NewAuthKey) => Promise<CreatedAuthKey>>(),
  revokeAuthKey:
    vi.fn<
      (
        id: string,
        keyId: string,
        options: { endSessions: boolean },
      ) => Promise<void>
    >(),
}));
vi.mock("@/lib/api/v2-machines", () => api);

const {
  useAuthKeys,
  useChangeMachine,
  useCreateAuthKey,
  useCreateMachine,
  useDeleteMachine,
  useMachine,
  useRevokeAuthKey,
  useVaultMachines,
} = await import("./use-machines");
const { useEndSession, useVaultSessions } =
  await import("./use-agent-sessions");
const { ApiScopeProvider } = await import("@/providers/api-scope-provider");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");
const { anAuthKey, aMachine } =
  await import("@/lib/screens/machines/machine-fixtures");

const sessionsApi = vi.hoisted(() => ({
  end: vi.fn<(id: string) => Promise<void>>(),
  list: vi.fn<
    (query: AgentSessionListQuery) => Promise<V2Page<AgentSessionSummary>>
  >(),
}));
vi.mock("@/lib/api/v2-agent-sessions", () => sessionsApi);

// Built from parts: a scanner reads the shape, not the word "planted".
const PLANTED = ["oc", "auth", "planted0123", "planted0123456789"].join("_");

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const k = queryKeysFor({}).v2;

const page = <T,>(data: T[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: "req-1",
  });

/** `scoped`: under the provider, which reads the organization off the
 *  route being drawn. */
const setup = (scoped = false) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>
      {scoped ? <ApiScopeProvider>{children}</ApiScopeProvider> : children}
    </QueryClientProvider>
  );
  return { client, wrapper };
};

/** What every machine write makes stale, of the reads the helper seeds
 *  under each root: nothing of services, activity, usage or requests. */
const MACHINE_READS = [
  "api keys",
  "machines",
  "session s1",
  "sessions lists",
  "vaults",
];

afterEach(() => {
  where.pathname = "/account";
  for (const fn of Object.values(api)) fn.mockReset();
  for (const fn of Object.values(sessionsApi)) fn.mockReset();
  vi.mocked(toast.success).mockClear();
});

describe("the machine reads", () => {
  it("a vault's list is read under the organization's own key", async () => {
    api.listOfVault.mockResolvedValue(page([aMachine()]));
    where.pathname = "/o/org-7/v/v1/access";
    const { client, wrapper } = setup(true);
    const { result } = renderHook(() => useVaultMachines("v1", "c2"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.listOfVault.mock.calls).toEqual([["v1", "c2"]]);
    const scoped = queryKeysFor({ organizationId: "org-7" }).v2.machines;
    expect(client.getQueryData(scoped.list("v1", "c2"))).toEqual(
      page([aMachine()]),
    );
    // Nothing under the keys of a page naming no organization.
    expect(client.getQueryData(k.machines.list("v1", "c2"))).toBe(undefined);
  });

  // One vault's page never stands in for another vault's.
  it("keeps the last page of the same vault's list on screen, and not another vault's", async () => {
    api.listOfVault.mockResolvedValueOnce(page([aMachine()], "c2"));
    const { wrapper } = setup();
    const machines = renderHook(
      ({ vaultId, cursor }: { vaultId: string; cursor: string | null }) =>
        useVaultMachines(vaultId, cursor),
      { wrapper, initialProps: { vaultId: "v1", cursor: firstPage() } },
    );
    await waitFor(() => expect(machines.result.current.isSuccess).toBe(true));
    api.listOfVault.mockReturnValue(new Promise(() => {}));
    machines.rerender({ vaultId: "v1", cursor: "c2" });
    expect(machines.result.current.isPlaceholderData).toBe(true);
    expect(machines.result.current.data?.data).toEqual([aMachine()]);

    machines.rerender({ vaultId: "v2", cursor: null });
    expect(machines.result.current.data).toBeUndefined();
    expect(machines.result.current.isPlaceholderData).toBe(false);
  });

  it("a machine opened from a list draws from its row until its own read answers", async () => {
    api.get.mockReturnValue(new Promise(() => {}));
    const { client, wrapper } = setup();
    client.setQueryData(
      k.machines.list("v1", null),
      page([aMachine({ name: "from the list" })]),
    );
    const { result } = renderHook(() => useMachine("mch1"), { wrapper });
    expect(result.current.data?.name).toBe("from the list");
    expect(result.current.isPlaceholderData).toBe(true);
  });

  it("a refused read is not asked again", async () => {
    api.get.mockRejectedValue(refusal(404));
    const { wrapper } = setup();
    const { result } = renderHook(() => useMachine("mch1"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it("auth keys add the next page under the first", async () => {
    api.listAuthKeys.mockImplementation(async (_, cursor) =>
      cursor === "c2"
        ? page([anAuthKey({ id: "ak2" })])
        : page([anAuthKey()], "c2"),
    );
    const { wrapper } = setup();
    const { result } = renderHook(() => useAuthKeys("mch1"), { wrapper });
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    await waitFor(() =>
      expect(
        result.current.data?.pages.flatMap((p) => p.data.map((a) => a.id)),
      ).toEqual(["ak1", "ak2"]),
    );
    expect(api.listAuthKeys.mock.calls).toEqual([
      ["mch1", null],
      ["mch1", "c2"],
    ]);
  });
});

describe("the machine writes: what each makes stale", () => {
  it("a new machine: every machine read, the sessions, the vaults and the API keys, and nothing else", async () => {
    api.create.mockResolvedValue(aMachine());
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useCreateMachine(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({
        vaultId: "v1",
        machine: { name: "ci-runner" },
        idempotencyKey: "try-1",
      }),
    );
    expect(stale).toEqual(MACHINE_READS);
    expect(api.create.mock.calls).toEqual([
      ["v1", { name: "ci-runner" }, "try-1"],
    ]);
  });

  it("a pause: says so, and its page holds the answer at once", async () => {
    api.change.mockResolvedValue(aMachine({ paused: true }));
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useChangeMachine(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({
        machineId: "mch1",
        change: { paused: true },
      }),
    );
    expect(stale).toEqual(MACHINE_READS);
    expect(api.change.mock.calls).toEqual([["mch1", { paused: true }]]);
    expect(toast.success).toHaveBeenCalledWith("Machine paused");
    expect(client.getQueryData(k.machines.detail("mch1"))).toEqual(
      aMachine({ paused: true }),
    );
  });

  it("says turned on, and saved for a rename", async () => {
    api.change.mockResolvedValue(aMachine());
    const { wrapper } = setup();
    const { result } = renderHook(() => useChangeMachine(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({
        machineId: "mch1",
        change: { paused: false },
      });
      await result.current.mutateAsync({
        machineId: "mch1",
        change: { name: "new" },
      });
    });
    expect(vi.mocked(toast.success).mock.calls).toEqual([
      ["Machine turned on"],
      ["Machine saved"],
    ]);
  });

  // A 404 means it was deleted elsewhere since it was read.
  it("a refused change: no toast, and the same reads are asked again", async () => {
    api.change.mockRejectedValue(refusal(404));
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useChangeMachine(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({
        machineId: "mch1",
        change: { paused: true },
      }),
    );
    expect(stale).toEqual(MACHINE_READS);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  // Nothing of it is fresh: whoever opens its address next asks again.
  it("a delete: the same reads are stale, its own among them", async () => {
    api.remove.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useDeleteMachine(), { wrapper });
    client.setQueryData(k.machines.detail("mch1"), aMachine());
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync("mch1"),
    );
    expect(stale).toEqual(MACHINE_READS);
    expect(client.getQueryState(k.machines.detail("mch1"))?.isInvalidated).toBe(
      true,
    );
    expect(toast.success).toHaveBeenCalledWith("Machine deleted");
  });

  /** A machine's page as it stands when Delete is pressed: its three own
   *  reads, and a list beside them. */
  const openPage = async () => {
    api.get.mockResolvedValue(aMachine());
    api.listAuthKeys.mockResolvedValue(page([anAuthKey()]));
    sessionsApi.list.mockResolvedValue(page([]));
    api.listOfVault.mockResolvedValue(page([aMachine()]));
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({
        machine: useMachine("mch1"),
        authKeys: useAuthKeys("mch1"),
        sessions: useVaultSessions("v1", "live", "", null, "mch1"),
        list: useVaultMachines("v1", null),
        remove: useDeleteMachine(),
      }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.machine.isSuccess).toBe(true);
      expect(result.current.authKeys.isSuccess).toBe(true);
      expect(result.current.sessions.isSuccess).toBe(true);
      expect(result.current.list.isSuccess).toBe(true);
    });
    return result;
  };

  // Its page is on screen until the list has opened, and each of its own
  // reads would answer 404 from the delete on.
  it("a delete asks the lists again, and nothing of the machine it deleted", async () => {
    api.remove.mockResolvedValue(undefined);
    const result = await openPage();
    await act(() => result.current.remove.mutateAsync("mch1"));
    await waitFor(() => expect(api.listOfVault).toHaveBeenCalledTimes(2));
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.listAuthKeys).toHaveBeenCalledTimes(1);
    expect(sessionsApi.list).toHaveBeenCalledTimes(1);
  });

  // A 404 means it was deleted elsewhere since it was read: its page asks
  // again and says so.
  it("a refused delete asks every read again, its own among them", async () => {
    api.remove.mockRejectedValue(refusal(404));
    const result = await openPage();
    await act(async () => {
      await expect(result.current.remove.mutateAsync("mch1")).rejects.toThrow();
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    expect(api.listAuthKeys).toHaveBeenCalledTimes(2);
    expect(sessionsApi.list).toHaveBeenCalledTimes(2);
    expect(api.listOfVault).toHaveBeenCalledTimes(2);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("a revoke: sends the box as it stands", async () => {
    api.revokeAuthKey.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useRevokeAuthKey(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({
        machineId: "mch1",
        keyId: "ak1",
        endSessions: true,
      }),
    );
    expect(stale).toEqual(MACHINE_READS);
    expect(api.revokeAuthKey.mock.calls).toEqual([
      ["mch1", "ak1", { endSessions: true }],
    ]);
    expect(toast.success).toHaveBeenCalledWith("Auth key revoked");
  });

  // A row of the machines counts its live sessions.
  it("a session write refreshes the machines and the devices", async () => {
    sessionsApi.end.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useEndSession(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({ id: "s1" }),
    );
    expect(stale).toContain("machines");
    expect(stale).toContain("devices");
  });
});

describe("useCreateAuthKey", () => {
  const made = (): CreatedAuthKey => ({ ...anAuthKey(), key: PLANTED });

  it("hands the key to the caller once, and returns the row without it", async () => {
    api.createAuthKey.mockResolvedValue(made());
    const { client, wrapper } = setup();
    const reveal = vi.fn<(token: string) => void>();
    const { result } = renderHook(() => useCreateAuthKey(), { wrapper });
    let answer: unknown;
    const stale = await staleAfter(client, k, async () => {
      answer = await result.current.mutateAsync({
        machineId: "mch1",
        authKey: { name: "First key", expiresInDays: 90 },
        reveal,
      });
    });
    expect(reveal).toHaveBeenCalledExactlyOnceWith(PLANTED);
    expect(answer).toEqual(anAuthKey());
    expect(stale).toEqual(MACHINE_READS);
    expect(api.createAuthKey.mock.calls).toEqual([
      ["mch1", { name: "First key", expiresInDays: 90 }],
    ]);
  });

  it("a refused call hands nothing over", async () => {
    api.createAuthKey.mockRejectedValue(refusal(409));
    const { wrapper } = setup();
    const reveal = vi.fn<(token: string) => void>();
    const { result } = renderHook(() => useCreateAuthKey(), { wrapper });
    await expect(
      result.current.mutateAsync({
        machineId: "mch1",
        authKey: { name: "First key", expiresInDays: 90 },
        reveal,
      }),
    ).rejects.toBeInstanceOf(V2ApiError);
    expect(reveal).not.toHaveBeenCalled();
  });

  // The answer is the only place the key ever is. The client must hold
  // none of it: not while the dialog is open, not after.
  it("keeps the key nowhere in the client, open or closed", async () => {
    api.createAuthKey.mockResolvedValue(made());
    const { client, wrapper } = setup();
    const { result, unmount } = renderHook(() => useCreateAuthKey(), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync({
        machineId: "mch1",
        authKey: { name: "n", expiresInDays: 30 },
        reveal: () => undefined,
      });
    });
    expect(held(client)).not.toContain(PLANTED);
    expect(JSON.stringify(result.current.data ?? null)).not.toContain(PLANTED);
    unmount();
    await waitFor(() => expect(client.getMutationCache().getAll()).toEqual([]));
    expect(held(client)).not.toContain(PLANTED);
  });
});
