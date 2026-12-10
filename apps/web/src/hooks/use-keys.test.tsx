// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
} from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2Page } from "@/lib/api/v2-client";
import type { CreatedKey, Key, NewKey } from "@/lib/api/v2-keys";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const queryKeys = queryKeysFor({});

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  list: vi.fn<(cursor?: string | null) => Promise<V2Page<Key>>>(),
  create: vi.fn<(key: NewKey) => Promise<CreatedKey>>(),
  revoke:
    vi.fn<
      (id: string, options: { revokeAuthKeys: boolean }) => Promise<void>
    >(),
  confirm: vi.fn<(password: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-keys", () => api);

const { useApiKeys, useConfirmItsYou, useCreateApiKey, useRevokeApiKey } =
  await import("./use-keys");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const key = (n: number): Key => ({
  id: `k${n}`,
  name: `Key ${n}`,
  permissions: ["manage"],
  createdVia: "dashboard",
  agentKind: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  expiresAt: null,
  lastUsedAt: null,
  authKeyCount: 0,
});

// Built from parts: a scanner reads the shape, not the word "planted".
const PLANTED = ["oc", "key", "planted0123", "planted0123456789"].join("_");
const PASSWORD = "planted-password-0123456789";
const REVOKE = { id: "k1", revokeAuthKeys: true };
const NEW: NewKey = {
  name: "Key 1",
  permissions: ["manage"],
  expiresInDays: 90,
};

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

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("useApiKeys", () => {
  it("is pending, then holds the first page under the list key", async () => {
    api.list.mockResolvedValue({ data: [key(1)], nextCursor: null });
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useApiKeys(), { wrapper });
    expect(result.current.isPending).toBe(true);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.list).toHaveBeenCalledWith(null);
    expect(result.current.data?.pages).toEqual([
      { data: [key(1)], nextCursor: null },
    ]);
    expect(result.current.hasNextPage).toBe(false);
    expect(client.getQueryState(k().apiKeys.list())?.status).toBe("success");
  });

  it("asks for the next page with the cursor the API gave", async () => {
    api.list.mockImplementation(async (cursor) =>
      cursor === "c2"
        ? { data: [key(2)], nextCursor: null }
        : { data: [key(1)], nextCursor: "c2" },
    );
    const { wrapper } = setup();
    const { result } = renderHook(() => useApiKeys(), { wrapper });
    await waitFor(() => expect(result.current.hasNextPage).toBe(true));
    await act(async () => {
      await result.current.fetchNextPage();
    });
    expect(api.list).toHaveBeenLastCalledWith("c2");
    await waitFor(() =>
      expect(
        result.current.data?.pages.flatMap((page) =>
          page.data.map((x) => x.id),
        ),
      ).toEqual(["k1", "k2"]),
    );
    expect(result.current.hasNextPage).toBe(false);
  });

  it("does not ask again after a refusal", async () => {
    api.list.mockRejectedValue(refusal(403));
    const { wrapper } = setup();
    const { result } = renderHook(() => useApiKeys(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(1);
  });

  it("asks once more after a server error", async () => {
    api.list.mockRejectedValue(refusal(500));
    const { wrapper } = setup();
    const { result } = renderHook(() => useApiKeys(), { wrapper });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(api.list).toHaveBeenCalledTimes(2);
  });
});

describe("useCreateApiKey", () => {
  it("hands the key to `reveal` once and returns the row without it", async () => {
    api.create.mockResolvedValue({ ...key(1), key: PLANTED });
    const { wrapper } = setup();
    const reveal = vi.fn<(token: string) => void>();
    const { result } = renderHook(() => useCreateApiKey(), { wrapper });
    let made: Key | undefined;
    await act(async () => {
      made = await result.current.mutateAsync({ key: NEW, reveal });
    });
    expect(api.create).toHaveBeenCalledWith(NEW);
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(reveal).toHaveBeenCalledWith(PLANTED);
    expect(made).toEqual(key(1));
    expect(JSON.stringify(made)).not.toContain(PLANTED);
  });

  // The no-value test: after a create, nothing the client holds has the
  // key in it. Not a query, and not the mutation's data or variables.
  it("leaves the key nowhere in the query or mutation cache", async () => {
    api.create.mockResolvedValue({ ...key(1), key: PLANTED });
    api.list.mockResolvedValue({ data: [key(1)], nextCursor: null });
    const { client, wrapper } = setup();
    const lists = renderHook(() => useApiKeys(), { wrapper });
    await waitFor(() => expect(lists.result.current.isSuccess).toBe(true));
    const { result } = renderHook(() => useCreateApiKey(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ key: NEW, reveal: () => undefined });
    });
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(held(client)).toContain("Key 1");
    expect(held(client)).not.toContain(PLANTED);
    expect(JSON.stringify(result.current.data)).not.toContain(PLANTED);
  });

  it("marks the keys list stale and leaves the other /v2 keys alone", async () => {
    api.create.mockResolvedValue({ ...key(1), key: PLANTED });
    const { client, wrapper } = setup();
    client.setQueryData(k().apiKeys.list(), { seeded: 1 });
    client.setQueryData(k().vaults.list("", null), { seeded: 1 });
    client.setQueryData(queryKeys.me(), { seeded: 1 });
    const { result } = renderHook(() => useCreateApiKey(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ key: NEW, reveal: () => undefined });
    });
    expect(client.getQueryState(k().apiKeys.list())?.isInvalidated).toBe(true);
    expect(client.getQueryState(k().vaults.list("", null))?.isInvalidated).toBe(
      false,
    );
    expect(client.getQueryState(queryKeys.me())?.isInvalidated).toBe(false);
  });

  it("on a refusal: no reveal, no toast, nothing marked stale, the error kept", async () => {
    api.create.mockRejectedValue(refusal(409));
    const { client, wrapper } = setup();
    client.setQueryData(k().apiKeys.list(), { seeded: 1 });
    const reveal = vi.fn<(token: string) => void>();
    const { result } = renderHook(() => useCreateApiKey(), { wrapper });
    await act(async () => {
      await result.current
        .mutateAsync({ key: NEW, reveal })
        .catch(() => undefined);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(reveal).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(client.getQueryState(k().apiKeys.list())?.isInvalidated).toBe(false);
  });
});

describe("useRevokeApiKey", () => {
  it("revokes by id, says so and marks the list stale", async () => {
    api.revoke.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    client.setQueryData(k().apiKeys.list(), { seeded: 1 });
    client.setQueryData(k().vaults.list("", null), { seeded: 1 });
    client.setQueryData(k().agentSessions.list(null, "live", "", null), {
      seeded: 1,
    });
    client.setQueryData(k().identities.ownComputers(), { seeded: 1 });
    const { result } = renderHook(() => useRevokeApiKey(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(REVOKE);
    });
    // The auth keys it made may have gone with it.
    expect(
      client.getQueryState(k().identities.ownComputers())?.isInvalidated,
    ).toBe(true);
    expect(api.revoke.mock.calls).toEqual([["k1", { revokeAuthKeys: true }]]);
    expect(toast.success).toHaveBeenCalledWith("Key revoked");
    expect(client.getQueryState(k().apiKeys.list())?.isInvalidated).toBe(true);
    // A session names the person's live key that started it.
    expect(
      client.getQueryState(k().agentSessions.list(null, "live", "", null))
        ?.isInvalidated,
    ).toBe(true);
    expect(client.getQueryState(k().vaults.list("", null))?.isInvalidated).toBe(
      false,
    );
  });

  it("on a refusal: no toast, nothing stale", async () => {
    api.revoke.mockRejectedValue(refusal(403));
    const { client, wrapper } = setup();
    client.setQueryData(k().apiKeys.list(), { seeded: 1 });
    const { result } = renderHook(() => useRevokeApiKey(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(REVOKE).catch(() => undefined);
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(client.getQueryState(k().apiKeys.list())?.isInvalidated).toBe(false);
  });

  it("on a 404, revoked elsewhere since: asks the key and session lists again, with no toast", async () => {
    api.revoke.mockRejectedValue(refusal(404));
    const { client, wrapper } = setup();
    client.setQueryData(k().apiKeys.list(), { seeded: 1 });
    client.setQueryData(k().agentSessions.list(null, "live", "", null), {
      seeded: 1,
    });
    const { result } = renderHook(() => useRevokeApiKey(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(REVOKE).catch(() => undefined);
    });
    expect(toast.success).not.toHaveBeenCalled();
    // The list no longer shows the key as live.
    expect(client.getQueryState(k().apiKeys.list())?.isInvalidated).toBe(true);
    expect(
      client.getQueryState(k().agentSessions.list(null, "live", "", null))
        ?.isInvalidated,
    ).toBe(true);
  });
});

describe("useRevokeApiKey, and a session list on screen", () => {
  // The sessions name the person's live keys, so they are stale. They are
  // not read again at once: the Keys page shows none of them.
  it("marks a session list stale without asking for it again", async () => {
    api.revoke.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const readSessions = vi.fn(async () => ({ seeded: 1 }));
    const sessionsKey = k().agentSessions.list("v1", "live", "", null);
    const shown = renderHook(
      () => useQuery({ queryKey: sessionsKey, queryFn: readSessions }),
      { wrapper },
    );
    await waitFor(() => expect(shown.result.current.isSuccess).toBe(true));
    expect(readSessions).toHaveBeenCalledTimes(1);

    const { result } = renderHook(() => useRevokeApiKey(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(REVOKE);
    });
    expect(client.getQueryState(sessionsKey)?.isInvalidated).toBe(true);
    expect(readSessions).toHaveBeenCalledTimes(1);
  });
});

describe("useConfirmItsYou", () => {
  it("sends the password and marks nothing stale", async () => {
    api.confirm.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    client.setQueryData(k().apiKeys.list(), { seeded: 1 });
    const { result } = renderHook(() => useConfirmItsYou(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(PASSWORD);
    });
    expect(api.confirm.mock.calls).toEqual([[PASSWORD]]);
    expect(client.getQueryState(k().apiKeys.list())?.isInvalidated).toBe(false);
  });

  // The password is the mutation's variable. Once its screen is gone, the
  // client must not still hold it.
  it("keeps the password nowhere once its screen is gone", async () => {
    api.confirm.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    const { result, unmount } = renderHook(() => useConfirmItsYou(), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync(PASSWORD);
    });
    unmount();
    await waitFor(() => expect(client.getMutationCache().getAll()).toEqual([]));
    expect(held(client)).not.toContain(PASSWORD);
  });
});
