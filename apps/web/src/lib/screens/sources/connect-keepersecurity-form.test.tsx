// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SourceConnectInput, VaultSource } from "@/lib/api/v2-sources";

// Connecting Keeper over the `/v2` client, which is faked: what each method
// sends, and that what was typed for one method is not sent as another.

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const api = vi.hoisted(() => ({
  connect:
    vi.fn<
      (vaultId: string, input: SourceConnectInput) => Promise<VaultSource>
    >(),
}));
vi.mock("@/lib/api/v2-sources", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-sources")>()),
  ...api,
}));

const { ConnectKeeperSecurityForm } =
  await import("./connect-keepersecurity-form");

const show = () => {
  const onConnected = vi.fn();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ConnectKeeperSecurityForm
        vaultId="v1"
        onPendingChange={() => {}}
        onConnected={onConnected}
        onCancel={() => {}}
      />
    </QueryClientProvider>,
  );
  return { onConnected };
};

const pick = async (option: string) => {
  await userEvent.click(
    screen.getByRole("combobox", { name: "Configuration method" }),
  );
  await userEvent.click(screen.getByRole("option", { name: option }));
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  api.connect.mockReset();
  api.connect.mockResolvedValue({ id: "s1" } as VaultSource);
});

describe("connecting Keeper Security", () => {
  it("starts with a one-time access token and sends it as one", async () => {
    show();
    expect(
      screen.getByRole("combobox", { name: "Configuration method" }),
    ).toHaveTextContent("One-time access token");
    await userEvent.type(
      screen.getByLabelText("One-time access token"),
      "  US:abc123  ",
    );
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(api.connect).toHaveBeenCalledWith("v1", {
        provider: "keepersecurity",
        method: "one_time_token",
        value: "US:abc123",
      }),
    );
  });

  it.each([
    ["Base64 configuration", "base64", "eyJob3N0bmFtZSI6In0="],
    ["JSON configuration", "json", '{"hostname":"keepersecurity.com"}'],
  ])("sends a %s as the method picked", async (option, method, value) => {
    show();
    await pick(option);
    const field = screen.getByLabelText(option);
    await userEvent.click(field);
    await userEvent.paste(value);
    await userEvent.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(api.connect).toHaveBeenCalledWith("v1", {
        provider: "keepersecurity",
        method,
        value,
      }),
    );
  });

  it("drops what was typed when the method changes", async () => {
    show();
    await userEvent.type(
      screen.getByLabelText("One-time access token"),
      "US:abc123",
    );
    await pick("JSON configuration");
    expect(screen.getByLabelText("JSON configuration")).toHaveValue("");
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
  });
});
