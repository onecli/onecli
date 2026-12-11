// @vitest-environment jsdom
import type { ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { V2ApiError } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";
import { lastVaultKey } from "@/lib/last-vault";

/**
 * The vault the shell's links lead to. The one this browser remembers is
 * never trusted unread: a deleted vault, or one another person left in
 * this browser, would make every sidebar row a link to Not found.
 */

const path = vi.hoisted(() => ({ now: "/o/o1/usage" }));
vi.mock("next/navigation", () => ({ usePathname: () => path.now }));
const getVault = vi.hoisted(() => vi.fn<(id: string) => Promise<Vault>>());
vi.mock("@/lib/api/v2-vaults", () => ({ get: getVault }));

const { useOpenVaultId } = await import("./use-open-vault");

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "no",
    details: [],
    requestId: null,
  });

const open = () =>
  renderHook(() => useOpenVaultId("o1"), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        {children}
      </QueryClientProvider>
    ),
  });

beforeEach(() => {
  path.now = "/o/o1/usage";
  getVault.mockReset();
});
afterEach(() => window.localStorage.clear());

describe("useOpenVaultId", () => {
  it("is the vault the address names, which is not read here", () => {
    path.now = "/o/o1/v/v9/services";
    window.localStorage.setItem(lastVaultKey("o1"), "v1");
    const { result } = open();
    expect(result.current).toBe("v9");
    expect(getVault).not.toHaveBeenCalled();
  });

  it("is the remembered vault on a page that names none", async () => {
    window.localStorage.setItem(lastVaultKey("o1"), "v1");
    getVault.mockResolvedValue({ id: "v1" } as Vault);
    const { result } = open();
    expect(result.current).toBe("v1");
    await waitFor(() => expect(getVault).toHaveBeenCalledWith("v1"));
    expect(result.current).toBe("v1");
  });

  it.each([403, 404])(
    "forgets a remembered vault the API answers %i for",
    async (status) => {
      window.localStorage.setItem(lastVaultKey("o1"), "gone");
      getVault.mockRejectedValue(refusal(status));
      const { result } = open();
      await waitFor(() => expect(result.current).toBeNull());
      expect(window.localStorage.getItem(lastVaultKey("o1"))).toBeNull();
    },
  );

  // A suspended member: every read of the organization answers 401. The
  // sidebar then links to no vault, and the vault is theirs again when
  // they are restored.
  it("names no vault while the organization refuses the person, and keeps it remembered", async () => {
    window.localStorage.setItem(lastVaultKey("o1"), "v1");
    getVault.mockRejectedValue(refusal(401));
    const { result } = open();
    await waitFor(() => expect(result.current).toBeNull());
    expect(window.localStorage.getItem(lastVaultKey("o1"))).toBe("v1");
  });

  it("keeps it when the read fails for another reason", async () => {
    window.localStorage.setItem(lastVaultKey("o1"), "v1");
    getVault.mockRejectedValue(refusal(500));
    const { result } = open();
    await waitFor(() => expect(getVault).toHaveBeenCalled());
    expect(result.current).toBe("v1");
    expect(window.localStorage.getItem(lastVaultKey("o1"))).toBe("v1");
  });

  // `/account` names no organization, so the API client would send none.
  it("reads nothing on a page that names no organization", () => {
    path.now = "/account";
    window.localStorage.setItem(lastVaultKey("o1"), "v1");
    const { result } = open();
    expect(result.current).toBe("v1");
    expect(getVault).not.toHaveBeenCalled();
  });

  it("is null when nothing is remembered", () => {
    const { result } = open();
    expect(result.current).toBeNull();
    expect(getVault).not.toHaveBeenCalled();
  });
});
