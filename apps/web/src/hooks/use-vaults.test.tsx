// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { Vault } from "@/lib/api/v2-vaults";

// Rendered without `ApiScopeProvider`: the keys of a page naming no scope.
const k = queryKeysFor({}).v2;

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
// Where the scoped cases are: a page of organization o1.
vi.mock("next/navigation", () => ({
  usePathname: () => "/o/o1/vaults",
}));

const api = vi.hoisted(() => ({
  remove: vi.fn<(id: string) => Promise<void>>(),
  rename: vi.fn<(id: string, name: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-vaults")>()),
  remove: api.remove,
  rename: api.rename,
}));

const { useDeleteVault, useRenameVault } = await import("./use-vaults");
const { ApiScopeProvider } = await import("@/providers/api-scope-provider");
const { lastVaultKey } = await import("@/lib/last-vault");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { toast } = await import("sonner");

const setup = () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

/** The bell's two reads: what sessions asked for, and what waits on a person. */
const bell = () => [k.accessRequests.waiting(null), k.approvals.list(null)];
const lists = () => [k.vaults.root(), k.agentSessions.root()];

const invalidated = (client: QueryClient, key: readonly unknown[]) =>
  client.getQueryState(key)?.isInvalidated;

afterEach(() => {
  api.remove.mockReset();
  api.rename.mockReset();
  vi.mocked(toast.success).mockClear();
  window.localStorage.clear();
});

describe("deleting a vault", () => {
  it("marks the vaults, the sessions and the bell's two reads stale", async () => {
    api.remove.mockResolvedValue(undefined);
    const { client, wrapper } = setup();
    for (const key of [...lists(), ...bell()]) client.setQueryData(key, []);

    const { result } = renderHook(() => useDeleteVault(), { wrapper });
    act(() => result.current.mutate("v1"));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(api.remove.mock.calls.map(([id]) => id)).toEqual(["v1"]);
    expect(toast.success).toHaveBeenCalledWith("Vault deleted");
    for (const key of [...lists(), ...bell()])
      expect(invalidated(client, key), key.join("/")).toBe(true);
  });

  it("a rename leaves the bell alone: its requests are still there", async () => {
    api.rename.mockResolvedValue(aVault({ id: "v1", name: "Staging" }));
    const { client, wrapper } = setup();
    for (const key of [...lists(), ...bell()]) client.setQueryData(key, []);

    const { result } = renderHook(() => useRenameVault(), { wrapper });
    act(() => result.current.mutate({ id: "v1", name: "Staging" }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    for (const key of lists())
      expect(invalidated(client, key), key.join("/")).toBe(true);
    for (const key of bell())
      expect(invalidated(client, key), key.join("/")).toBe(false);
  });
});

// The sidebar links to the vault this browser last opened in the
// organization. A deleted one is forgotten with the delete itself, so no
// link waits for a read to find it gone.
describe("deleting a vault, on a page of its organization", () => {
  const inOrganization = () => {
    const client = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={client}>
        <ApiScopeProvider>{children}</ApiScopeProvider>
      </QueryClientProvider>
    );
    return { wrapper };
  };
  const remembered = () => window.localStorage.getItem(lastVaultKey("o1"));

  it("forgets it as the vault last opened there", async () => {
    api.remove.mockResolvedValue(undefined);
    window.localStorage.setItem(lastVaultKey("o1"), "v1");
    const { result } = renderHook(() => useDeleteVault(), inOrganization());
    act(() => result.current.mutate("v1"));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(remembered()).toBeNull();
  });

  it("keeps another vault that is remembered there", async () => {
    api.remove.mockResolvedValue(undefined);
    window.localStorage.setItem(lastVaultKey("o1"), "v2");
    const { result } = renderHook(() => useDeleteVault(), inOrganization());
    act(() => result.current.mutate("v1"));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(remembered()).toBe("v2");
  });

  it("keeps it when the delete is refused", async () => {
    api.remove.mockRejectedValue(new Error("refused"));
    window.localStorage.setItem(lastVaultKey("o1"), "v1");
    const { result } = renderHook(() => useDeleteVault(), inOrganization());
    act(() => result.current.mutate("v1"));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(remembered()).toBe("v1");
  });
});
