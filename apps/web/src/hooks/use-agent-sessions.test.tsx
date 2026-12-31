// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  AgentSessionEnd,
  AgentSessionListQuery,
  AgentSessionSummary,
  StartAgentSession,
} from "@/lib/api/v2-agent-sessions";
import type { V2Page } from "@/lib/api/v2-client";
import {
  aSession,
  aSessionSummary,
} from "@/lib/screens/sessions/session-fixtures";
import { queryKeysFor } from "@/lib/api/keys";
import { setupClient, staleAfter } from "@/test/stale-after";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const KEYS = queryKeysFor({}).v2;

/**
 * What each session write makes stale, listed whole. The screens' tests
 * see these hooks only where a screen happens to look.
 */

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const api = vi.hoisted(() => ({
  list: vi.fn<
    (query: AgentSessionListQuery) => Promise<V2Page<AgentSessionSummary>>
  >(),
  get: vi.fn<(id: string) => Promise<AgentSession>>(),
  start:
    vi.fn<
      (session: StartAgentSession) => Promise<AgentSession & { token: string }>
    >(),
  change:
    vi.fn<
      (
        id: string,
        body: { name: string } | AgentSessionEnd,
      ) => Promise<AgentSession>
    >(),
  end: vi.fn<(id: string) => Promise<void>>(),
  addService: vi.fn<(id: string, serviceId: string) => Promise<void>>(),
  removeService: vi.fn<(id: string, serviceId: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...api,
}));

const {
  SERVICE_SESSIONS_SHOWN,
  useAddSessionServices,
  useAgentSession,
  useChangeSessionEnd,
  useEndSession,
  useRemoveSessionService,
  useRenameSession,
  useServiceSessions,
  useStartSession,
  useVaultSessions,
} = await import("./use-agent-sessions");
const { V2ApiError } = await import("@/lib/api/v2-client");

/** Every read a session write is about. */
const SESSION_READS = [
  "devices",
  "machines",
  "session s1",
  "sessions lists",
  "usage",
  "vaults",
];

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: null,
  });

const TOKEN = ["oc", "agent", "PLANTED-0000000000"].join("_");

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
});

describe("the session writes: what each makes stale", () => {
  it("a start: the session reads, the vaults and usage. Its token goes to the caller alone", async () => {
    api.start.mockResolvedValue({
      ...aSession(),
      token: TOKEN,
      gateway: { address: "gw.test:10255", scheme: "http" },
    } as AgentSession & { token: string });
    const { client, wrapper } = setupClient();
    const { result } = renderHook(() => useStartSession(), { wrapper });
    const reveal = vi.fn<(token: string, session: AgentSession) => void>();
    let answer: unknown;
    const stale = await staleAfter(client, KEYS, async () => {
      answer = await result.current.mutateAsync({
        session: { vaultId: "v1", services: ["svc1"], noExpiry: true },
        reveal,
      });
    });
    expect(stale).toEqual(SESSION_READS);
    expect(reveal).toHaveBeenCalledOnce();
    expect(reveal.mock.calls[0]?.[0]).toBe(TOKEN);
    // The session it is handed with is the one without its token.
    expect(reveal.mock.calls[0]?.[1]).toMatchObject({ id: aSession().id });
    expect(JSON.stringify(reveal.mock.calls[0]?.[1])).not.toContain(TOKEN);
    expect(JSON.stringify(answer)).not.toContain(TOKEN);
  });

  it("a start: usage's counts go stale, and what a session has no part in stays as read", async () => {
    api.start.mockResolvedValue({
      ...aSession(),
      token: TOKEN,
      gateway: { address: "gw.test:10255", scheme: "http" },
    } as AgentSession & { token: string });
    const { client, wrapper } = setupClient();
    // Usage names the sessions it counts, for the organization and for
    // one vault.
    const stale = [
      KEYS.usage.summary(30, {}),
      KEYS.usage.summary(30, { vault: "v1" }),
    ];
    const fresh = [KEYS.apiKeys.root(), KEYS.sources.root()];
    for (const key of [...stale, ...fresh]) client.setQueryData(key, []);
    const { result } = renderHook(() => useStartSession(), { wrapper });
    await result.current.mutateAsync({
      session: { vaultId: "v1", name: "Deploy", services: "all" },
      reveal: vi.fn<(token: string, session: AgentSession) => void>(),
    });
    for (const key of stale)
      expect(client.getQueryState(key)?.isInvalidated, key.join("/")).toBe(
        true,
      );
    for (const key of fresh)
      expect(client.getQueryState(key)?.isInvalidated, key.join("/")).toBe(
        false,
      );
  });

  it("a rename: the lists and usage only, and the session's page gets the answer", async () => {
    const renamed = aSession({ name: "new-name" });
    api.change.mockResolvedValue(renamed);
    const { client, wrapper } = setupClient();
    const { result } = renderHook(() => useRenameSession(), { wrapper });
    const stale = await staleAfter(client, KEYS, () =>
      result.current.mutateAsync({ id: "s1", name: "new-name" }),
    );
    expect(stale).toEqual(["sessions lists", "usage"]);
    expect(api.change).toHaveBeenCalledWith("s1", { name: "new-name" });
  });

  // The page shows the new name on the answer: a rename does not mark the
  // session's own read stale, so nothing but this write would bring it.
  it("a rename: the session's page holds the answer at once", async () => {
    const renamed = aSession({ id: "s1", name: "new-name" });
    api.change.mockResolvedValue(renamed);
    const { client, wrapper } = setupClient();
    const { result } = renderHook(() => useRenameSession(), { wrapper });
    await act(() => result.current.mutateAsync({ id: "s1", name: "new-name" }));
    expect(client.getQueryData(KEYS.agentSessions.detail("s1"))).toEqual(
      renamed,
    );
    expect(api.get).not.toHaveBeenCalled();
  });

  it("a new end: every session read", async () => {
    api.change.mockResolvedValue(aSession());
    const { client, wrapper } = setupClient();
    const { result } = renderHook(() => useChangeSessionEnd(), { wrapper });
    const stale = await staleAfter(client, KEYS, () =>
      result.current.mutateAsync({ id: "s1", end: { noExpiry: true } }),
    );
    expect(stale).toEqual(SESSION_READS);
    expect(api.change).toHaveBeenCalledWith("s1", { noExpiry: true });
  });

  // The session's page shows the new end on the answer, not a read later:
  // nothing here reads the session again, so only the write can put it there.
  it("a new end: the session's page holds the answer at once", async () => {
    const changed = aSession({ id: "s1", name: "the answer" });
    api.change.mockResolvedValue(changed);
    const { client, wrapper } = setupClient();
    const { result } = renderHook(() => useChangeSessionEnd(), { wrapper });
    await act(() =>
      result.current.mutateAsync({ id: "s1", end: { noExpiry: true } }),
    );
    expect(client.getQueryData(KEYS.agentSessions.detail("s1"))).toEqual(
      changed,
    );
    expect(api.get).not.toHaveBeenCalled();
  });

  it.each([
    ["ended", () => api.end.mockResolvedValue()],
    ["already gone (404)", () => api.end.mockRejectedValue(refusal(404))],
  ])("an end, %s: every session read", async (_name, arrange) => {
    arrange();
    const { client, wrapper } = setupClient();
    const { result } = renderHook(() => useEndSession(), { wrapper });
    const stale = await staleAfter(client, KEYS, () =>
      result.current.mutateAsync({ id: "s1" }),
    );
    expect(stale).toEqual(SESSION_READS);
  });

  it("taking a service away: every session read, refused or not", async () => {
    api.removeService.mockRejectedValue(refusal(409));
    const { client, wrapper } = setupClient();
    const { result } = renderHook(() => useRemoveSessionService(), {
      wrapper,
    });
    const stale = await staleAfter(client, KEYS, () =>
      result.current.mutateAsync({ session: { id: "s1" }, serviceId: "svc1" }),
    );
    expect(stale).toEqual(SESSION_READS);
  });
});

describe("giving a session more of its vault", () => {
  it("gives each id in its own call, in order, and marks the reads stale once", async () => {
    api.addService.mockResolvedValue();
    const { client, wrapper } = setupClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const { result } = renderHook(() => useAddSessionServices(), { wrapper });
    const added: string[] = [];
    const stale = await staleAfter(client, KEYS, () =>
      result.current.mutateAsync({
        session: { id: "s1" },
        serviceIds: ["svc1", "svc2", "src1"],
        onAdded: (id) => added.push(id),
      }),
    );
    expect(api.addService.mock.calls).toEqual([
      ["s1", "svc1"],
      ["s1", "svc2"],
      ["s1", "src1"],
    ]);
    expect(added).toEqual(["svc1", "svc2", "src1"]);
    expect(stale).toEqual(SESSION_READS);
    // One round for the run: five roots, not five for each id.
    expect(invalidate).toHaveBeenCalledTimes(5);
  });

  it("stops at a refusal, keeps what landed before it, and still marks the reads stale", async () => {
    api.addService.mockResolvedValueOnce().mockRejectedValueOnce(refusal(404));
    const { client, wrapper } = setupClient();
    const { result } = renderHook(() => useAddSessionServices(), { wrapper });
    const added: string[] = [];
    const stale = await staleAfter(client, KEYS, () =>
      result.current.mutateAsync({
        session: { id: "s1" },
        serviceIds: ["svc1", "svc2", "svc3"],
        onAdded: (id) => added.push(id),
      }),
    );
    expect(added).toEqual(["svc1"]);
    expect(api.addService).toHaveBeenCalledTimes(2);
    expect(stale).toEqual(SESSION_READS);
  });
});

// The token is shown once. It goes to the caller's own state and to
// nothing that outlives the dialog.
describe("a start, and what the client holds after it", () => {
  const everything = (client: QueryClient) =>
    JSON.stringify([
      client
        .getQueryCache()
        .getAll()
        .map((query) => [query.queryKey, query.state.data]),
      client
        .getMutationCache()
        .getAll()
        .map((mutation) => [mutation.state.variables, mutation.state.data]),
    ]);

  it("keeps the token in no cache, and drops the finished call once it is let go", async () => {
    api.start.mockResolvedValue({
      ...aSession(),
      token: TOKEN,
      gateway: { address: "gw.test:10255", scheme: "http" },
    } as AgentSession & { token: string });
    const { client, wrapper } = setupClient();
    const { result } = renderHook(() => useStartSession(), { wrapper });
    await act(() =>
      result.current.mutateAsync({
        session: { vaultId: "v1", name: "qa-7f3a", services: ["svc1"] },
        reveal: () => {},
      }),
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(everything(client)).not.toContain(TOKEN);
    // The control: the finished call is still held, and found by its name.
    expect(everything(client)).toContain("qa-7f3a");

    act(() => result.current.reset());
    await waitFor(() =>
      expect(client.getMutationCache().getAll()).toHaveLength(0),
    );
  });
});

describe("the agent session reads", () => {
  /** One more try for a server error, at once: the hooks' own retry rule
   *  is what these cases check. */
  const setup = () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retryDelay: 0 } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    return { client, wrapper };
  };

  it("a vault's sessions: one page, under the vault's own list key", async () => {
    const page = { data: [aSessionSummary()], nextCursor: "c2" };
    api.list.mockResolvedValue(page);
    const { client, wrapper } = setup();
    const { result } = renderHook(
      () => useVaultSessions("v1", "live", "qa", null),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.list.mock.calls).toEqual([
      [
        {
          vaultId: "v1",
          identityId: null,
          status: "live",
          q: "qa",
          cursor: null,
        },
      ],
    ]);
    expect(
      client.getQueryData(KEYS.agentSessions.list("v1", "live", "qa", null)),
    ).toEqual(page);
  });

  it("keeps the last page of the same vault while the next state, search or page loads", async () => {
    api.list.mockResolvedValueOnce({
      data: [aSessionSummary()],
      nextCursor: "c2",
    });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ cursor }: { cursor: string | null }) =>
        useVaultSessions("v1", "live", "", cursor),
      { wrapper, initialProps: { cursor: null as string | null } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    api.list.mockReturnValue(new Promise(() => {}));
    rerender({ cursor: "c2" });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data?.data).toEqual([aSessionSummary()]);
  });

  // Another vault's sessions on this vault's page would be a wrong
  // answer, not a slow one.
  it("never shows another vault's sessions while a vault loads", async () => {
    api.list.mockResolvedValueOnce({
      data: [aSessionSummary()],
      nextCursor: null,
    });
    const { wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ vaultId }: { vaultId: string }) =>
        useVaultSessions(vaultId, "live", "", null),
      { wrapper, initialProps: { vaultId: "v1" } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    api.list.mockReturnValue(new Promise(() => {}));
    rerender({ vaultId: "v2" });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPlaceholderData).toBe(false);
  });

  it("the live sessions of one service: one more than the page shows", async () => {
    api.list.mockResolvedValue({ data: [], nextCursor: null });
    const { wrapper } = setup();
    const { result } = renderHook(() => useServiceSessions("v1", "svc1"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.list.mock.calls).toEqual([
      [
        {
          vaultId: "v1",
          serviceId: "svc1",
          status: "live",
          limit: SERVICE_SESSIONS_SHOWN + 1,
        },
      ],
    ]);
  });

  it("one session draws from its list row first, with no services, until its own read answers", async () => {
    let answer: (session: AgentSession) => void = () => {};
    api.get.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const { client, wrapper } = setup();
    client.setQueryData(KEYS.agentSessions.list("v1", "ended", "", null), {
      data: [aSessionSummary({ id: "s1", name: "from the row" })],
      nextCursor: null,
    });
    const { result } = renderHook(() => useAgentSession("s1"), { wrapper });
    expect(result.current.isPlaceholderData).toBe(true);
    expect(result.current.data?.name).toBe("from the row");
    // A row counts the services and does not name them.
    expect(result.current.data?.services).toEqual([]);

    await act(async () => answer(aSession()));
    await waitFor(() => expect(result.current.isPlaceholderData).toBe(false));
    expect(result.current.data).toEqual(aSession());
  });

  it("one session with no row in any list has nothing to show while it loads", () => {
    api.get.mockReturnValue(new Promise(() => {}));
    const { wrapper } = setup();
    const { result } = renderHook(() => useAgentSession("s1"), { wrapper });
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPending).toBe(true);
  });

  it("one session asks nothing while it is held back", () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useAgentSession("s1", false), {
      wrapper,
    });
    expect(result.current.fetchStatus).toBe("idle");
    expect(api.get).not.toHaveBeenCalled();
  });

  it.each([403, 404])("a %i is not asked for a second time", async (status) => {
    api.get.mockRejectedValue(refusal(status));
    api.list.mockRejectedValue(refusal(status));
    const { wrapper } = setup();
    const one = renderHook(() => useAgentSession("s1"), { wrapper });
    const many = renderHook(() => useVaultSessions("v1", "live", "", null), {
      wrapper,
    });
    await waitFor(() => expect(one.result.current.isError).toBe(true));
    await waitFor(() => expect(many.result.current.isError).toBe(true));
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("a server error is tried once more, and no more", async () => {
    api.get.mockRejectedValue(refusal(503));
    api.list.mockRejectedValue(refusal(503));
    const { wrapper } = setup();
    const one = renderHook(() => useAgentSession("s1"), { wrapper });
    const many = renderHook(() => useServiceSessions("v1", "svc1"), {
      wrapper,
    });
    await waitFor(() => expect(one.result.current.isError).toBe(true));
    await waitFor(() => expect(many.result.current.isError).toBe(true));
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});
