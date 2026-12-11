// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { Device } from "@/lib/api/v2-devices";
import { aDevice } from "./device-fixtures";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  listDevices:
    vi.fn<
      (cursor?: string | null, limit?: number) => Promise<V2Page<Device>>
    >(),
  renameDevice:
    vi.fn<(id: string, body: { name: string }) => Promise<Device>>(),
  signOutDevice: vi.fn<(id: string) => Promise<void>>(),
  signOutAllDevices: vi.fn<() => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-devices", () => api);

const { DevicesCard } = await import("./devices-card");

const LAPTOP = aDevice({
  id: "d1",
  name: "ada-mbp",
  organization: { id: "o1", name: "Acme" },
  liveSessionCount: 2,
});
const RUNNER = aDevice({
  id: "d2",
  name: "build-box",
  organization: { id: "o2", name: "Side project" },
  status: "signed_out",
  manages: null,
  signedInAt: null,
  expiresAt: null,
  agentKind: null,
});
const OLD = aDevice({
  id: "d3",
  name: "old-pc",
  status: "paused",
  manages: null,
  signedInAt: null,
  expiresAt: null,
  agentKind: null,
});

const show = () =>
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
      }
    >
      <DevicesCard />
    </QueryClientProvider>,
  );

const rowOf = (name: string) =>
  within(screen.getByText(name).closest("tr") ?? document.body);

afterEach(() => {
  for (const mock of Object.values(api)) mock.mockReset();
});

describe("the Devices section of /account", () => {
  it("lists the devices of every organization, each with its status and what it may do", async () => {
    api.listDevices.mockResolvedValue({
      data: [LAPTOP, RUNNER, OLD],
      nextCursor: null,
    });
    show();
    expect(await screen.findByText("ada-mbp")).toBeInTheDocument();
    expect(rowOf("ada-mbp").getByText("Acme")).toBeInTheDocument();
    expect(rowOf("ada-mbp").getByText("Signed in")).toBeInTheDocument();
    expect(rowOf("build-box").getByText("Side project")).toBeInTheDocument();
    // A device whose key ran out is still signed out from here.
    expect(rowOf("build-box").getByText("Signed out")).toBeInTheDocument();
    expect(
      rowOf("build-box").getByRole("button", { name: "Sign out build-box" }),
    ).toBeInTheDocument();
    // A device paused before devices lost their pause is only signed out.
    expect(rowOf("old-pc").getByText("Paused")).toBeInTheDocument();
    expect(
      rowOf("old-pc").queryByRole("button", { name: "Rename old-pc" }),
    ).toBeNull();
    expect(
      rowOf("old-pc").getByRole("button", { name: "Sign out old-pc" }),
    ).toBeInTheDocument();
    // From /account, no organization is named.
    expect(api.listDevices).toHaveBeenCalledWith(null);
  });

  it("signs one device out only after the person confirms, and says what ends", async () => {
    api.listDevices.mockResolvedValue({ data: [LAPTOP], nextCursor: null });
    api.signOutDevice.mockResolvedValue();
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Sign out ada-mbp" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText(/Its 2 active agent sessions end\./)).toBeVisible();
    expect(api.signOutDevice).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Sign out" }));
    await waitFor(() => expect(api.signOutDevice).toHaveBeenCalledWith("d1"));
    expect(api.signOutAllDevices).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("signs out of every device with one confirmed call", async () => {
    api.listDevices.mockResolvedValue({
      data: [LAPTOP, RUNNER],
      nextCursor: null,
    });
    api.signOutAllDevices.mockResolvedValue();
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Sign out of all devices" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    await userEvent.click(
      dialog.getByRole("button", { name: "Sign out of all" }),
    );
    await waitFor(() => expect(api.signOutAllDevices).toHaveBeenCalledOnce());
    expect(api.signOutDevice).not.toHaveBeenCalled();
  });

  it("with no device, says how to sign one in and offers no sign-out", async () => {
    api.listDevices.mockResolvedValue({ data: [], nextCursor: null });
    show();
    expect(await screen.findByText(/No device is signed in/)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Sign out of all devices" }),
    ).toBeNull();
  });
});
