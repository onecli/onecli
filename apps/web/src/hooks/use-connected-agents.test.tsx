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
import type { AgentListQuery, ConnectedAgent } from "@/lib/api/v2-agents";
import type { V2Page } from "@/lib/api/v2-client";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const flush = vi.hoisted(() =>
  vi.fn<(vaultId?: string) => Promise<void>>(async () => undefined),
);
vi.mock("@/lib/api/cache", () => ({ invalidateGatewayCache: flush }));

const agentsApi = vi.hoisted(() => ({
  list: vi.fn<(query: AgentListQuery) => Promise<V2Page<ConnectedAgent>>>(),
  listMine:
    vi.fn<
      (query: {
        since: string;
        limit: number;
      }) => Promise<V2Page<ConnectedAgent>>
    >(),
  get: vi.fn<(id: string) => Promise<ConnectedAgent>>(),
  rename: vi.fn<(id: string, name: string) => Promise<ConnectedAgent>>(),
  disconnect: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agents", () => agentsApi);

const {
  ARRIVAL_GIVE_UP_MS,
  ARRIVAL_POLL_MS,
  NEW_AGENT_MS,
  NEW_AGENTS_POLL_MS,
  NEW_AGENTS_READ,
  connectedSince,
  newAgentsSince,
  useAgentArrival,
  useNextAgentArrival,
  useConnectedAgent,
  useDisconnectAgent,
  useNewAgents,
  useRenameAgent,
  useVaultAgents,
} = await import("./use-connected-agents");
const { V2ApiError } = await import("@/lib/api/v2-client");

const agent = (over: Partial<ConnectedAgent> = {}): ConnectedAgent => ({
  id: "a1",
  name: "qa-7f3a",
  vaultId: "v1",
  vault: { id: "v1", name: "Engineering", personal: false, logoUrl: null },
  runtime: "docker",
  provider: null,
  kind: null,
  createdBy: null,
  lastSeenAt: null,
  createdAt: "2026-11-26T10:00:00.000Z",
  expiresAt: null,
  status: "active",
  ...over,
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
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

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
const SEEDED = () => ({
  "agents list v1": k().agents.list("v1", "", null),
  "agent a1": k().agents.detail("a1"),
  "agent a9": k().agents.detail("a9"),
  "vaults list": k().vaults.list("", null),
  "items list v1": [...k().items.list("v1"), null],
  me: queryKeys.me(),
});

afterEach(() => {
  vi.useRealTimers();
  for (const fn of Object.values(agentsApi)) fn.mockReset();
  flush.mockClear();
});

describe("the agent reads", () => {
  it("a vault's agents: pending, then the page, under the list key", async () => {
    agentsApi.list.mockResolvedValue({ data: [agent()], nextCursor: "c2" });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useVaultAgents("v1", "qa", null), {
      wrapper,
    });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(agentsApi.list).toHaveBeenCalledWith({
      vaultId: "v1",
      q: "qa",
      cursor: null,
    });
    expect(client.getQueryData(k().agents.list("v1", "qa", null))).toEqual({
      data: [agent()],
      nextCursor: "c2",
    });
  });

  it("keeps the same vault's rows while a search loads, never another vault's", async () => {
    agentsApi.list.mockResolvedValueOnce({ data: [agent()], nextCursor: null });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ vaultId, q }: { vaultId: string; q: string }) =>
        useVaultAgents(vaultId, q, null),
      { wrapper, initialProps: { vaultId: "v1", q: "" } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    agentsApi.list.mockReturnValue(new Promise(() => {}));
    rerender({ vaultId: "v1", q: "qa" });
    expect(result.current.isPlaceholderData).toBe(true);
    rerender({ vaultId: "v2", q: "" });
    expect(result.current.data).toBeUndefined();
  });

  it("the list key and the vault prefix stay one shape", () => {
    const prefix = k().vaultAgentLists("v1");
    expect(k().agents.list("v1", "q", "c").slice(0, prefix.length)).toEqual([
      ...prefix,
    ]);
  });

  it.each([403, 404])("an agent: a %i is the error, asked once", async (s) => {
    agentsApi.get.mockRejectedValue(refusal(s));
    const { wrapper } = setup();
    const { result } = renderHook(() => useConnectedAgent("a1"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(agentsApi.get).toHaveBeenCalledTimes(1);
  });
});

describe("the agent writes", () => {
  it("rename: the agent keys go stale, the gateway is not flushed", async () => {
    agentsApi.rename.mockResolvedValue(agent({ name: "Prod bot" }));
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useRenameAgent(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync({ id: "a1", name: "Prod bot" }),
    );
    expect(stale).toEqual(["agent a1", "agent a9", "agents list v1"]);
    expect(flush).not.toHaveBeenCalled();
  });

  it("disconnect: agents and vaults go stale, its page is dropped, the API flushes", async () => {
    agentsApi.disconnect.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useDisconnectAgent(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync("a1"),
    );
    expect(stale).toEqual(["agent a9", "agents list v1", "vaults list"]);
    expect(client.getQueryState(k().agents.detail("a1"))).toBeUndefined();
    expect(flush).not.toHaveBeenCalled();
  });

  it("a refused disconnect flushes nothing and changes nothing", async () => {
    agentsApi.disconnect.mockRejectedValue(refusal(403));
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useDisconnectAgent(), { wrapper });
    const stale = await staleAfter(client, SEEDED(), () =>
      result.current.mutateAsync("a1").catch(() => undefined),
    );
    expect(stale).toEqual([]);
    expect(flush).not.toHaveBeenCalled();
  });
});

describe("the agent connected banner's read", () => {
  const NOW = Date.parse("2026-11-26T12:00:00.000Z");
  const DAY_AGO = new Date(NOW - NEW_AGENT_MS).toISOString();

  it("starts a day ago, or just after the newest agent it was closed for", () => {
    expect(newAgentsSince(null, NOW)).toBe(DAY_AGO);
    expect(newAgentsSince("2026-11-26T11:00:00.000Z", NOW)).toBe(
      "2026-11-26T11:00:00.001Z",
    );
    // Closed for an agent older than a day: the day still bounds it.
    expect(newAgentsSince("2026-11-20T11:00:00.000Z", NOW)).toBe(DAY_AGO);
    expect(newAgentsSince("garbage", NOW)).toBe(DAY_AGO);
  });

  it("an agent it finds on a later read makes the lists, vaults and totals stale", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const first = agent({ id: "a1" });
    agentsApi.listMine.mockResolvedValue({ data: [first], nextCursor: null });
    const { client, wrapper } = setup();
    const others = {
      "agents list v1": k().agents.list("v1", "", null),
      "vaults list": k().vaults.list("", null),
      counts: k().counts(),
      "agent a1": k().agents.detail("a1"),
    };
    for (const key of Object.values(others))
      client.setQueryData(key, { seeded: 1 });
    const stale = () =>
      Object.entries(others)
        .filter(([, key]) => client.getQueryState(key)?.isInvalidated)
        .map(([name]) => name)
        .sort();
    const { result } = renderHook(() => useNewAgents(null), { wrapper });
    await waitFor(() => expect(result.current.data?.data).toEqual([first]));
    expect(agentsApi.listMine).toHaveBeenCalledWith({
      since: expect.any(String),
      limit: NEW_AGENTS_READ,
    });
    // The first read is the screen's own: nothing else is read again.
    expect(stale()).toEqual([]);

    // The same newest agent on the next turn changes nothing either.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NEW_AGENTS_POLL_MS);
    });
    expect(agentsApi.listMine).toHaveBeenCalledTimes(2);
    expect(stale()).toEqual([]);

    const second = agent({ id: "a2", createdAt: "2026-11-26T10:05:00.000Z" });
    agentsApi.listMine.mockResolvedValue({
      data: [second, first],
      nextCursor: null,
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NEW_AGENTS_POLL_MS);
    });
    await waitFor(() => expect(result.current.data?.data[0]?.id).toBe("a2"));
    expect(stale()).toEqual(["agents list v1", "counts", "vaults list"]);
  });
});

describe("waiting for the agent to connect", () => {
  it("reads both times on the server's clock", () => {
    const since = "2026-11-26T10:00:00.000Z";
    expect(connectedSince(agent({ createdAt: since }), since)).toBe(true);
    expect(
      connectedSince(agent({ createdAt: "2026-11-26T09:59:59.000Z" }), since),
    ).toBe(false);
    expect(connectedSince(agent({ createdAt: "garbage" }), since)).toBe(false);
  });

  it("asks nothing with no command shown", () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useAgentArrival("v1", null), {
      wrapper,
    });
    expect(result.current).toEqual({
      agent: null,
      timedOut: false,
      isError: false,
    });
    expect(agentsApi.list).not.toHaveBeenCalled();
  });

  it("asks every 2 s for the newest agent, and stops when a new one is there", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const older = agent({ id: "a0", createdAt: "2026-11-25T10:00:00.000Z" });
    const fresh = agent({ id: "a2", createdAt: "2026-11-26T10:00:05.000Z" });
    agentsApi.list.mockResolvedValue({ data: [older], nextCursor: null });
    const { client, wrapper } = setup();
    client.setQueryData(k().agents.list("v1", "", null), { seeded: 1 });
    client.setQueryData(k().newAgents(null), { seeded: 1 });
    const { result } = renderHook(
      () => useAgentArrival("v1", "2026-11-26T10:00:00.000Z"),
      { wrapper },
    );
    await waitFor(() => expect(agentsApi.list).toHaveBeenCalledTimes(1));
    expect(agentsApi.list).toHaveBeenCalledWith({ vaultId: "v1", limit: 1 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS);
    });
    expect(agentsApi.list).toHaveBeenCalledTimes(2);
    expect(result.current.agent).toBeNull();

    agentsApi.list.mockResolvedValue({ data: [fresh], nextCursor: null });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS);
    });
    await waitFor(() => expect(result.current.agent?.id).toBe("a2"));
    expect(
      client.getQueryState(k().agents.list("v1", "", null))?.isInvalidated,
    ).toBe(true);
    // The "agent connected" banner asks again at once, not at its next turn.
    expect(client.getQueryState(k().newAgents(null))?.isInvalidated).toBe(true);
    const calls = agentsApi.list.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS * 5);
    });
    expect(agentsApi.list).toHaveBeenCalledTimes(calls);
  });

  it("gives up after 10 minutes and asks no more", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    agentsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    const { wrapper } = setup();
    const { result } = renderHook(
      () => useAgentArrival("v1", "2026-11-26T10:00:00.000Z"),
      { wrapper },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ARRIVAL_GIVE_UP_MS);
    });
    await waitFor(() => expect(result.current.timedOut).toBe(true));
    const calls = agentsApi.list.mock.calls.length;
    expect(calls).toBeGreaterThan(250);
    expect(calls).toBeLessThanOrEqual(302);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ARRIVAL_POLL_MS * 10);
    });
    expect(agentsApi.list).toHaveBeenCalledTimes(calls);
  });
});

describe("waiting for the next agent after a copy", () => {
  it("asks nothing until the prompt is copied", () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useNextAgentArrival("v1"), {
      wrapper,
    });
    expect(result.current.started).toBe(false);
    expect(result.current.agent).toBeNull();
    expect(agentsApi.list).not.toHaveBeenCalled();
  });

  it("waits for an agent made after the vault's newest one, on the server's clock", async () => {
    const older = agent({ id: "a0", createdAt: "2026-11-26T10:00:00.000Z" });
    const fresh = agent({ id: "a2", createdAt: "2026-11-26T10:00:00.001Z" });
    agentsApi.list.mockResolvedValue({ data: [older], nextCursor: null });
    const { wrapper } = setup();
    const { result } = renderHook(() => useNextAgentArrival("v1"), {
      wrapper,
    });
    await act(() => result.current.start());
    expect(result.current.started).toBe(true);
    // The agent that was there before the copy is not the new one.
    await waitFor(() => expect(agentsApi.list).toHaveBeenCalledTimes(2));
    expect(result.current.agent).toBeNull();
    agentsApi.list.mockResolvedValue({ data: [fresh], nextCursor: null });
    await waitFor(() => expect(result.current.agent?.id).toBe("a2"), {
      timeout: ARRIVAL_POLL_MS * 2,
    });
  });

  it("takes the first agent of a vault that had none", async () => {
    agentsApi.list.mockResolvedValueOnce({ data: [], nextCursor: null });
    agentsApi.list.mockResolvedValue({
      data: [agent({ id: "a1" })],
      nextCursor: null,
    });
    const { wrapper } = setup();
    const { result } = renderHook(() => useNextAgentArrival("v1"), {
      wrapper,
    });
    await act(() => result.current.start());
    await waitFor(() => expect(result.current.agent?.id).toBe("a1"));
  });

  it("keeps the first start while it waits, and drops the wait for another vault", async () => {
    agentsApi.list.mockResolvedValue({
      data: [agent({ createdAt: "2026-11-26T10:00:00.000Z" })],
      nextCursor: null,
    });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ vaultId }) => useNextAgentArrival(vaultId),
      { wrapper, initialProps: { vaultId: "v1" } },
    );
    await act(() => result.current.start());
    await waitFor(() => expect(agentsApi.list).toHaveBeenCalledTimes(2));
    // A second copy while it waits asks nothing new: the start stays.
    await act(() => result.current.start());
    expect(agentsApi.list).toHaveBeenCalledTimes(2);
    rerender({ vaultId: "v2" });
    expect(result.current.started).toBe(false);
  });

  it("starts no wait when the newest agent cannot be read", async () => {
    agentsApi.list.mockRejectedValue(refusal(500));
    const { wrapper } = setup();
    const { result } = renderHook(() => useNextAgentArrival("v1"), {
      wrapper,
    });
    await act(() => result.current.start());
    expect(result.current.started).toBe(false);
  });
});
