// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CliConfirmation, CliConnectOptions } from "./api";

/**
 * What the hooks add to the calls under them (`api.test.ts` holds the
 * calls): the read's key holds the terminal's code, and each write hands
 * its two words to the call in the call's own order.
 */

const api = vi.hoisted(() => ({
  getCliConnectOptions: vi.fn<(code?: string) => Promise<CliConnectOptions>>(),
  confirmCliSession:
    vi.fn<(code: string, organizationId: string) => Promise<CliConfirmation>>(),
  confirmIdentity:
    vi.fn<(organizationId: string, password: string) => Promise<void>>(),
}));
vi.mock("./api", () => api);

const { useCliConnectOptions, useConfirmCliSession, useConfirmIdentity } =
  await import("./hooks");

const OPTIONS: CliConnectOptions = {
  organizations: [{ id: "org-1", name: "Acme" }],
  useOnly: false,
};

const setup = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return { client, wrapper };
};

afterEach(() => {
  api.getCliConnectOptions.mockReset();
  api.confirmCliSession.mockReset();
  api.confirmIdentity.mockReset();
});

describe("the connect screen's read", () => {
  it("asks with the terminal's code, and another code is another read", async () => {
    api.getCliConnectOptions.mockImplementation(async (code) => ({
      ...OPTIONS,
      useOnly: code === "use-only-code",
    }));
    const { client, wrapper } = setup();
    const { result, rerender } = renderHook(
      ({ code }: { code?: string }) => useCliConnectOptions(code),
      { wrapper, initialProps: { code: "plain-code" } },
    );
    await waitFor(() => expect(result.current.data?.useOnly).toBe(false));
    expect(api.getCliConnectOptions).toHaveBeenLastCalledWith("plain-code");

    // One terminal's answer is never shown for another's code.
    rerender({ code: "use-only-code" });
    expect(result.current.data).toBeUndefined();
    await waitFor(() => expect(result.current.data?.useOnly).toBe(true));
    expect(api.getCliConnectOptions).toHaveBeenLastCalledWith("use-only-code");
    expect(api.getCliConnectOptions).toHaveBeenCalledTimes(2);
    expect(
      client.getQueryData(["cli-connect-options", "plain-code"]),
    ).toMatchObject({ useOnly: false });
  });

  it("asks with no code when the page has none, under a key of its own", async () => {
    api.getCliConnectOptions.mockResolvedValue(OPTIONS);
    const { client, wrapper } = setup();
    const { result } = renderHook(() => useCliConnectOptions(), { wrapper });
    await waitFor(() => expect(result.current.data).toEqual(OPTIONS));
    expect(api.getCliConnectOptions).toHaveBeenCalledWith(undefined);
    expect(client.getQueryData(["cli-connect-options", null])).toEqual(OPTIONS);
  });
});

describe("the connect screen's writes", () => {
  it("approves the terminal with the code first and the organization second, and hands back the answer", async () => {
    api.confirmCliSession.mockResolvedValue({ firstRunVaultId: "vault-1" });
    const { wrapper } = setup();
    const { result } = renderHook(() => useConfirmCliSession(), { wrapper });
    await expect(
      result.current.mutateAsync({ code: "the-code", organizationId: "org-1" }),
    ).resolves.toEqual({ firstRunVaultId: "vault-1" });
    expect(api.confirmCliSession.mock.calls).toEqual([["the-code", "org-1"]]);
  });

  it("confirms it is you with the organization first and the password second", async () => {
    api.confirmIdentity.mockResolvedValue(undefined);
    const { wrapper } = setup();
    const { result } = renderHook(() => useConfirmIdentity(), { wrapper });
    await result.current.mutateAsync({
      organizationId: "org-1",
      password: "a-password",
    });
    expect(api.confirmIdentity.mock.calls).toEqual([["org-1", "a-password"]]);
  });

  it("gives the screen the refusal as it was thrown", async () => {
    const refused = new Error("Pick an organization, then try again.");
    api.confirmCliSession.mockRejectedValue(refused);
    const { wrapper } = setup();
    const { result } = renderHook(() => useConfirmCliSession(), { wrapper });
    await expect(
      result.current.mutateAsync({ code: "the-code", organizationId: "" }),
    ).rejects.toBe(refused);
    await waitFor(() => expect(result.current.error).toBe(refused));
  });
});
