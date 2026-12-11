// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import type { Vault } from "@/lib/api/v2-vaults";

const api = vi.hoisted(() => ({
  vaults: vi.fn<(organizationId: string) => Promise<V2Page<Vault>>>(),
  services:
    vi.fn<
      (
        vaultId: string,
        organizationId: string,
      ) => Promise<{ services: Service[]; truncated: boolean }>
    >(),
}));
vi.mock("@/lib/api/v2-agent-session-requests", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-session-requests")>()),
  vaults: api.vaults,
  services: api.services,
}));

const { useRequestVaults, useRequestVaultServices } =
  await import("./use-agent-session-request");

const setup = () => {
  const client = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

afterEach(() => {
  api.vaults.mockReset();
  api.services.mockReset();
});

describe("the reads of the start-session screen", () => {
  it.each([undefined, ""])(
    "reads no vaults until an organization is picked (%j)",
    (organizationId) => {
      const { client, wrapper } = setup();
      const { result } = renderHook(() => useRequestVaults(organizationId), {
        wrapper,
      });
      expect(result.current.fetchStatus).toBe("idle");
      expect(client.isFetching()).toBe(0);
      expect(api.vaults).not.toHaveBeenCalled();
    },
  );

  it("reads the vaults of the organization picked", async () => {
    api.vaults.mockResolvedValue({ data: [], nextCursor: null });
    const { wrapper } = setup();
    const { result } = renderHook(() => useRequestVaults("org-1"), {
      wrapper,
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.vaults.mock.calls).toEqual([["org-1"]]);
  });

  it.each([
    ["", "v1"],
    ["org-1", undefined],
    ["org-1", ""],
  ])(
    "reads no services without both an organization and a vault (%j, %j)",
    (organizationId, vaultId) => {
      const { client, wrapper } = setup();
      const { result } = renderHook(
        () => useRequestVaultServices(organizationId, vaultId),
        { wrapper },
      );
      expect(result.current.fetchStatus).toBe("idle");
      expect(client.isFetching()).toBe(0);
      expect(api.services).not.toHaveBeenCalled();
    },
  );

  it("reads the vault's services in the organization picked", async () => {
    api.services.mockResolvedValue({ services: [], truncated: false });
    const { wrapper } = setup();
    const { result } = renderHook(
      () => useRequestVaultServices("org-1", "v1"),
      { wrapper },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(api.services.mock.calls).toEqual([["v1", "org-1"]]);
  });
});
