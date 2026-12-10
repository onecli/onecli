// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  Identity,
  IdentityChange,
  IdentityKind,
  NewAuthKey,
  NewIdentity,
} from "@/lib/api/v2-identities";

const where = vi.hoisted(() => ({ pathname: "/account" }));
vi.mock("next/navigation", () => ({ usePathname: () => where.pathname }));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  listOfVault:
    vi.fn<
      (
        vaultId: string,
        query: { kind: IdentityKind; cursor?: string | null },
      ) => Promise<V2Page<Identity>>
    >(),
  listOwnComputers:
    vi.fn<
      (cursor?: string | null, limit?: number) => Promise<V2Page<Identity>>
    >(),
  get: vi.fn<(id: string) => Promise<Identity>>(),
  create:
    vi.fn<
      (vaultId: string, identity: NewIdentity, key: string) => Promise<Identity>
    >(),
  change: vi.fn<(id: string, change: IdentityChange) => Promise<Identity>>(),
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
vi.mock("@/lib/api/v2-identities", () => api);

const {
  useAuthKeys,
  useChangeIdentity,
  useComputerArrival,
  useCreateAuthKey,
  useCreateIdentity,
  useDeleteIdentity,
  useIdentity,
  useOwnComputers,
  useRevokeAuthKey,
  useVaultComputers,
  useVaultIdentities,
} = await import("./use-identities");
const { useEndSession, useVaultSessions } =
  await import("./use-agent-sessions");
const { ARRIVAL_POLL_MS } = await import("./use-poll-until-found");
const { ApiScopeProvider } = await import("@/providers/api-scope-provider");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");
const { aComputer, anAuthKey, anIdentity } =
  await import("@/lib/screens/identities/identity-fixtures");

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

/** What every identity write makes stale, of the reads the helper seeds
 *  under each root: nothing of services, activity, usage or requests. */
const IDENTITY_READS = [
  "api keys",
  "identities",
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

describe("the identity reads", () => {
  it("a vault's two lists are two reads, each under the organization's own key", async () => {
    api.listOfVault.mockImplementation(async (_, { kind }) =>
      page([kind === "vault" ? anIdentity() : aComputer()]),
    );
    where.pathname = "/o/org-7/v/v1/identities";
    const { client, wrapper } = setup(true);
    const { result } = renderHook(
      () => ({
        identities: useVaultIdentities("v1", null),
        computers: useVaultComputers("v1", "c2"),
      }),
      { wrapper },
    );
    await waitFor(() =>
      expect(
        result.current.identities.isSuccess &&
          result.current.computers.isSuccess,
      ).toBe(true),
    );
    expect(api.listOfVault.mock.calls).toEqual([
      ["v1", { kind: "vault", cursor: null }],
      ["v1", { kind: "computer", cursor: "c2" }],
    ]);
    const scoped = queryKeysFor({ organizationId: "org-7" }).v2.identities;
    expect(client.getQueryData(scoped.list("v1", "vault", null))).toEqual(
      page([anIdentity()]),
    );
    expect(client.getQueryData(scoped.list("v1", "computer", "c2"))).toEqual(
      page([aComputer()]),
    );
    // Nothing under the keys of a page naming no organization.
    expect(client.getQueryData(k.identities.list("v1", "vault", null))).toBe(
      undefined,
    );
  });

  // One vault's page never stands in for another vault's.
  it("keeps the last page of the same vault's list on screen, and not another vault's", async () => {
    api.listOfVault.mockResolvedValueOnce(page([anIdentity()], "c2"));
    const { wrapper } = setup();
    const identities = renderHook(
      ({ vaultId, cursor }: { vaultId: string; cursor: string | null }) =>
        useVaultIdentities(vaultId, cursor),
      { wrapper, initialProps: { vaultId: "v1", cursor: firstPage() } },
    );
    await waitFor(() => expect(identities.result.current.isSuccess).toBe(true));
    api.listOfVault.mockReturnValue(new Promise(() => {}));
    identities.rerender({ vaultId: "v1", cursor: "c2" });
    expect(identities.result.current.isPlaceholderData).toBe(true);
    expect(identities.result.current.data?.data).toEqual([anIdentity()]);

    identities.rerender({ vaultId: "v2", cursor: null });
    expect(identities.result.current.data).toBeUndefined();
    expect(identities.result.current.isPlaceholderData).toBe(false);
  });

  it("an identity opened from a list draws from its row until its own read answers", async () => {
    api.get.mockReturnValue(new Promise(() => {}));
    const { client, wrapper } = setup();
    client.setQueryData(
      k.identities.list("v1", "vault", null),
      page([anIdentity({ name: "from the list" })]),
    );
    const { result } = renderHook(() => useIdentity("idn1"), { wrapper });
    expect(result.current.data?.name).toBe("from the list");
    expect(result.current.isPlaceholderData).toBe(true);
  });

  it("a refused read is not asked again", async () => {
    api.get.mockRejectedValue(refusal(404));
    const { wrapper } = setup();
    const { result } = renderHook(() => useIdentity("idn1"), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.get).toHaveBeenCalledTimes(1);
  });

  it("auth keys and own computers add the next page under the first", async () => {
    api.listAuthKeys.mockImplementation(async (_, cursor) =>
      cursor === "c2"
        ? page([anAuthKey({ id: "ak2" })])
        : page([anAuthKey()], "c2"),
    );
    api.listOwnComputers.mockImplementation(async (cursor) =>
      cursor === "m2"
        ? page([aComputer({ id: "cmp2" })])
        : page([aComputer()], "m2"),
    );
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({ keys: useAuthKeys("idn1"), computers: useOwnComputers() }),
      { wrapper },
    );
    await waitFor(() => expect(result.current.keys.hasNextPage).toBe(true));
    await act(async () => {
      await result.current.keys.fetchNextPage();
    });
    await waitFor(() =>
      expect(
        result.current.keys.data?.pages.flatMap((p) => p.data.map((a) => a.id)),
      ).toEqual(["ak1", "ak2"]),
    );
    expect(api.listAuthKeys.mock.calls).toEqual([
      ["idn1", null],
      ["idn1", "c2"],
    ]);
    await waitFor(() =>
      expect(result.current.computers.hasNextPage).toBe(true),
    );
    await act(async () => {
      await result.current.computers.fetchNextPage();
    });
    await waitFor(() =>
      expect(
        result.current.computers.data?.pages.flatMap((p) =>
          p.data.map((c) => c.id),
        ),
      ).toEqual(["cmp1", "cmp2"]),
    );
    expect(result.current.computers.hasNextPage).toBe(false);
    expect(api.listOwnComputers.mock.calls).toEqual([[null], ["m2"]]);
  });
});

describe("the identity writes: what each makes stale", () => {
  it("a new identity: every identity read, the sessions, the vaults and the API keys, and nothing else", async () => {
    api.create.mockResolvedValue(anIdentity());
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useCreateIdentity(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({
        vaultId: "v1",
        identity: { name: "ci-runner" },
        idempotencyKey: "try-1",
      }),
    );
    expect(stale).toEqual(IDENTITY_READS);
    expect(api.create.mock.calls).toEqual([
      ["v1", { name: "ci-runner" }, "try-1"],
    ]);
  });

  // The dialog sends the auth key's call next: it must not wait for the
  // list behind it.
  it("a new identity answers before its reads have come back", async () => {
    api.create.mockResolvedValue(anIdentity());
    api.listOfVault.mockReturnValue(new Promise<never>(() => undefined));
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({
        list: useVaultIdentities("v1", null),
        create: useCreateIdentity(),
      }),
      { wrapper },
    );
    await expect(
      result.current.create.mutateAsync({
        vaultId: "v1",
        identity: { name: "ci-runner" },
        idempotencyKey: "try-1",
      }),
    ).resolves.toEqual(anIdentity());
  });

  it("a pause: says so in the identity's own words, and its page holds the answer at once", async () => {
    api.change.mockResolvedValue(anIdentity({ paused: true }));
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useChangeIdentity(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({
        identity: anIdentity(),
        change: { paused: true },
      }),
    );
    expect(stale).toEqual(IDENTITY_READS);
    expect(api.change.mock.calls).toEqual([["idn1", { paused: true }]]);
    expect(toast.success).toHaveBeenCalledWith("Identity paused");
    expect(client.getQueryData(k.identities.detail("idn1"))).toEqual(
      anIdentity({ paused: true }),
    );
  });

  it("says computer for a computer, and saved for a rename", async () => {
    api.change.mockResolvedValue(aComputer());
    const { wrapper } = setup();
    const { result } = renderHook(() => useChangeIdentity(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({
        identity: aComputer(),
        change: { paused: false },
      });
      await result.current.mutateAsync({
        identity: anIdentity(),
        change: { name: "new" },
      });
    });
    expect(vi.mocked(toast.success).mock.calls).toEqual([
      ["Computer turned on"],
      ["Identity saved"],
    ]);
  });

  // A 404 means it was deleted elsewhere since it was read.
  it("a refused change: no toast, and the same reads are asked again", async () => {
    api.change.mockRejectedValue(refusal(404));
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useChangeIdentity(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({
        identity: anIdentity(),
        change: { paused: true },
      }),
    );
    expect(stale).toEqual(IDENTITY_READS);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  // Nothing of it is fresh: whoever opens its address next asks again.
  it("a delete: the same reads are stale, its own among them", async () => {
    api.remove.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useDeleteIdentity(), { wrapper });
    client.setQueryData(k.identities.detail("idn1"), anIdentity());
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({ id: "idn1", kind: "vault" }),
    );
    expect(stale).toEqual(IDENTITY_READS);
    expect(
      client.getQueryState(k.identities.detail("idn1"))?.isInvalidated,
    ).toBe(true);
    expect(toast.success).toHaveBeenCalledWith("Identity deleted");
  });

  /** An identity's page as it stands when Delete is pressed: its three
   *  own reads, and a list beside them. */
  const openPage = async () => {
    api.get.mockResolvedValue(anIdentity());
    api.listAuthKeys.mockResolvedValue(page([anAuthKey()]));
    sessionsApi.list.mockResolvedValue(page([]));
    api.listOfVault.mockResolvedValue(page([anIdentity()]));
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({
        identity: useIdentity("idn1"),
        authKeys: useAuthKeys("idn1"),
        sessions: useVaultSessions("v1", "live", "", null, "idn1"),
        list: useVaultIdentities("v1", null),
        remove: useDeleteIdentity(),
      }),
      { wrapper },
    );
    await waitFor(() => {
      expect(result.current.identity.isSuccess).toBe(true);
      expect(result.current.authKeys.isSuccess).toBe(true);
      expect(result.current.sessions.isSuccess).toBe(true);
      expect(result.current.list.isSuccess).toBe(true);
    });
    return result;
  };

  // Its page is on screen until the list has opened, and each of its own
  // reads would answer 404 from the delete on.
  it("a delete asks the lists again, and nothing of the identity it deleted", async () => {
    api.remove.mockResolvedValue(undefined);
    const result = await openPage();
    await act(() =>
      result.current.remove.mutateAsync({ id: "idn1", kind: "vault" }),
    );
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
      await expect(
        result.current.remove.mutateAsync({ id: "idn1", kind: "vault" }),
      ).rejects.toThrow();
    });
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    expect(api.listAuthKeys).toHaveBeenCalledTimes(2);
    expect(sessionsApi.list).toHaveBeenCalledTimes(2);
    expect(api.listOfVault).toHaveBeenCalledTimes(2);
    expect(toast.success).not.toHaveBeenCalled();
  });

  // The page that showed it leaves on the answer, not after the lists.
  it("a delete answers before its reads have come back", async () => {
    api.remove.mockResolvedValue(undefined);
    // A list is open, and its read never answers.
    api.listOfVault.mockReturnValue(new Promise<never>(() => undefined));
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({
        list: useVaultIdentities("v1", null),
        remove: useDeleteIdentity(),
      }),
      { wrapper },
    );
    await expect(
      result.current.remove.mutateAsync({ id: "idn1", kind: "vault" }),
    ).resolves.toBeUndefined();
  });

  it("a revoke: sends the box as it stands", async () => {
    api.revokeAuthKey.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useRevokeAuthKey(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({
        identityId: "idn1",
        keyId: "ak1",
        endSessions: true,
      }),
    );
    expect(stale).toEqual(IDENTITY_READS);
    expect(api.revokeAuthKey.mock.calls).toEqual([
      ["idn1", "ak1", { endSessions: true }],
    ]);
    expect(toast.success).toHaveBeenCalledWith("Auth key revoked");
  });

  // A row of the identities counts its live sessions.
  it("a session write refreshes the identities", async () => {
    sessionsApi.end.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useEndSession(), { wrapper });
    const stale = await staleAfter(client, k, () =>
      result.current.mutateAsync({ id: "s1" }),
    );
    expect(stale).toContain("identities");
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
        identityId: "idn1",
        authKey: { name: "First key", expiresInDays: 90 },
        reveal,
      });
    });
    expect(reveal).toHaveBeenCalledExactlyOnceWith(PLANTED);
    expect(answer).toEqual(anAuthKey());
    expect(stale).toEqual(IDENTITY_READS);
    expect(api.createAuthKey.mock.calls).toEqual([
      ["idn1", { name: "First key", expiresInDays: 90 }],
    ]);
  });

  it("a refused call hands nothing over", async () => {
    api.createAuthKey.mockRejectedValue(refusal(409));
    const { wrapper } = setup();
    const reveal = vi.fn<(token: string) => void>();
    const { result } = renderHook(() => useCreateAuthKey(), { wrapper });
    await expect(
      result.current.mutateAsync({
        identityId: "idn1",
        authKey: { name: "First key", expiresInDays: 90 },
        reveal,
      }),
    ).rejects.toBeInstanceOf(V2ApiError);
    expect(reveal).not.toHaveBeenCalled();
  });

  // The key is on screen as soon as the call answers: Done must not wait
  // for the list of keys behind the dialog.
  it("answers before its reads have come back", async () => {
    api.createAuthKey.mockResolvedValue(made());
    api.listAuthKeys.mockReturnValue(new Promise<never>(() => undefined));
    const { wrapper } = setup();
    const { result } = renderHook(
      () => ({ keys: useAuthKeys("idn1"), create: useCreateAuthKey() }),
      { wrapper },
    );
    await act(async () => {
      await result.current.create.mutateAsync({
        identityId: "idn1",
        authKey: { name: "n", expiresInDays: 30 },
        reveal: () => undefined,
      });
    });
    expect(result.current.create.isPending).toBe(false);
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
        identityId: "idn1",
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

describe("useComputerArrival", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it("asks nothing while its step is not the one shown", async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => useComputerArrival(false), {
      wrapper,
    });
    await pass(ARRIVAL_POLL_MS * 2);
    expect(result.current.fetchStatus).toBe("idle");
    expect(api.listOwnComputers).not.toHaveBeenCalled();
  });

  // Both kinds of sign-in make the computer, so this is the one check.
  it("asks every two seconds until the person has a computer, then stops for good", async () => {
    api.listOwnComputers.mockResolvedValue(page([]));
    const { wrapper } = setup();
    const { result } = renderHook(() => useComputerArrival(true), { wrapper });
    await pass(0);
    expect(api.listOwnComputers).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBeNull();
    await pass(ARRIVAL_POLL_MS);
    expect(api.listOwnComputers).toHaveBeenCalledTimes(2);

    api.listOwnComputers.mockResolvedValue(page([aComputer()]));
    await pass(ARRIVAL_POLL_MS);
    // The answer lands, then the hook is told: two more turns.
    await pass(1);
    await pass(1);
    expect(api.listOwnComputers).toHaveBeenCalledTimes(3);
    expect(result.current.data).toEqual(aComputer());
    await pass(ARRIVAL_POLL_MS * 5);
    expect(api.listOwnComputers).toHaveBeenCalledTimes(3);
    // A small page of the newest: the check needs only the first that works.
    expect(api.listOwnComputers).toHaveBeenLastCalledWith(null, 10);
  });

  // Its terminal can start nothing: it is not signed in.
  it("a paused computer, or one with no working auth key, is not an arrival", async () => {
    api.listOwnComputers.mockResolvedValue(
      page([
        aComputer({ id: "cmp1", paused: true }),
        aComputer({ id: "cmp2", authKeyCount: 0 }),
      ]),
    );
    const { wrapper } = setup();
    const { result } = renderHook(() => useComputerArrival(true), { wrapper });
    await pass(0);
    await pass(1);
    expect(api.listOwnComputers).toHaveBeenCalledTimes(1);
    expect(result.current.data).toBeNull();
  });

  it("an on computer with a working auth key is, behind ones that are not", async () => {
    api.listOwnComputers.mockResolvedValue(
      page([
        aComputer({ id: "cmp1", paused: true }),
        aComputer({ id: "cmp2", authKeyCount: 1 }),
      ]),
    );
    const { wrapper } = setup();
    const { result } = renderHook(() => useComputerArrival(true), { wrapper });
    await pass(0);
    await pass(1);
    await pass(1);
    expect(result.current.data?.id).toBe("cmp2");
  });
});
