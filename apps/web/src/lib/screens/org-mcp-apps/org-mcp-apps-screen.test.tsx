// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { OrgMcpApp, OrgMcpAppChange } from "@/lib/api/v2-mcp";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  apps: vi.fn<(organizationId?: string) => Promise<V2Page<OrgMcpApp>>>(),
  setApp:
    vi.fn<
      (id: OrgMcpApp["id"], allowed: boolean) => Promise<OrgMcpAppChange>
    >(),
}));
vi.mock("@/lib/api/v2-mcp", () => api);

const viewer = vi.hoisted(() => ({ role: "admin" }));
vi.mock("@/hooks/use-me", () => ({
  useMe: () => ({
    data: { organizations: [{ id: "o1", role: viewer.role }] },
  }),
}));

const { OrgMcpAppsScreen } = await import("./org-mcp-apps-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");
const { ADMINS_CHANGE_THESE, MCP_APPS_LINE, OTHER_APPS_LINE } =
  await import("./mcp-app-words");
const { default: Loading } =
  await import("@/app/(dashboard)/o/[orgId]/settings/(tabs)/mcp/loading");

const APPS: OrgMcpApp[] = [
  { id: "chatgpt", name: "ChatGPT", allowed: true },
  { id: "claude", name: "Claude", allowed: true },
  { id: "other", name: "Other apps", allowed: false },
];

let stored: OrgMcpApp[];

const show = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const spy = vi.spyOn(client, "invalidateQueries");
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<OrgMcpAppsScreen orgId="o1" />, { wrapper });
  return {
    /** The key roots asked again, by their own last word. */
    refreshed: () => spy.mock.calls.map(([filter]) => filter?.queryKey?.at(-1)),
  };
};

const switchOf = (name: string) => screen.findByRole("switch", { name });

beforeEach(() => {
  viewer.role = "admin";
  stored = APPS.map((app) => ({ ...app }));
  api.apps.mockReset().mockImplementation(async () => ({
    data: stored.map((app) => ({ ...app })),
    nextCursor: null,
  }));
  api.setApp.mockReset().mockImplementation(async (id, allowed) => {
    const app = stored.find((row) => row.id === id);
    if (!app) throw new Error("no such app");
    app.allowed = allowed;
    return { ...app, endedSessionCount: allowed ? 0 : 2 };
  });
  vi.mocked(toast.success).mockClear();
});

afterEach(cleanup);

describe("Settings, MCP", () => {
  it("draws the same line while it loads as once it has", async () => {
    const loading = render(<Loading />);
    expect(screen.getByText(MCP_APPS_LINE)).toBeVisible();
    // One row an app, and Other apps' with the line under its name.
    const rows = loading.container.querySelectorAll(".divide-y > div");
    expect(rows).toHaveLength(6);
    expect(
      [...rows].map(
        (row) => row.querySelectorAll('[data-slot="skeleton"]').length,
      ),
    ).toEqual([2, 2, 2, 2, 2, 3]);
    cleanup();
    show();
    expect(screen.getByText(MCP_APPS_LINE)).toBeVisible();
    expect(await switchOf("ChatGPT")).toBeChecked();
  });

  it("lists each app with its switch, and says what Other apps lets in", async () => {
    show();
    const list = await screen.findByRole("list", { name: "Chat apps" });
    expect(
      within(list)
        .getAllByRole("switch")
        .map((row) => row.getAttribute("aria-checked")),
    ).toEqual(["true", "true", "false"]);
    expect(await switchOf("Other apps")).toHaveAccessibleDescription(
      OTHER_APPS_LINE,
    );
  });

  it("turns an app on at once, with no question", async () => {
    const { refreshed } = show();
    fireEvent.click(await switchOf("Other apps"));
    await waitFor(() =>
      expect(api.setApp).toHaveBeenCalledExactlyOnceWith("other", true),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(async () =>
      expect(await switchOf("Other apps")).toBeChecked(),
    );
    expect(toast.success).toHaveBeenCalledWith("Other apps turned on");
    // Nothing ended: the session lists are left alone.
    expect(refreshed()).toEqual(["org-mcp-apps"]);
  });

  it("shows the switch on while the call runs, with every switch off limits", async () => {
    let answer: (change: OrgMcpAppChange) => void = () => {};
    api.setApp.mockImplementation(
      () =>
        new Promise<OrgMcpAppChange>((resolve) => {
          answer = resolve;
        }),
    );
    show();
    fireEvent.click(await switchOf("Other apps"));
    // Nothing was read again yet: the switch shows what was asked for.
    await waitFor(async () =>
      expect(await switchOf("Other apps")).toBeChecked(),
    );
    expect(api.apps).toHaveBeenCalledTimes(1);
    for (const row of screen.getAllByRole("switch")) expect(row).toBeDisabled();
    answer({
      id: "other",
      name: "Other apps",
      allowed: true,
      endedSessionCount: 0,
    });
    await waitFor(async () =>
      expect(await switchOf("Other apps")).toBeEnabled(),
    );
  });

  it("shows the stored value again after turning an app on is refused, in the API's words", async () => {
    api.setApp.mockRejectedValue(
      new V2ApiError({
        status: 403,
        code: "forbidden",
        message: "Only an admin can change which apps may connect.",
        details: [],
        requestId: "req-9",
      }),
    );
    show();
    fireEvent.click(await switchOf("Other apps"));
    expect(
      await screen.findByText(
        /Only an admin can change which apps may connect/,
      ),
    ).toBeVisible();
    expect(await switchOf("Other apps")).not.toBeChecked();
    expect(await switchOf("Other apps")).toBeEnabled();
  });

  it("asks before turning an app off, and does nothing on Cancel", async () => {
    show();
    fireEvent.click(await switchOf("ChatGPT"));
    const dialog = await screen.findByRole("alertdialog", {
      name: "Turn off ChatGPT?",
    });
    expect(dialog).toHaveTextContent(
      "This ends every connection from ChatGPT to this organization's vaults.",
    );
    expect(dialog).toHaveTextContent("each person has to connect again");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.setApp).not.toHaveBeenCalled();
    expect(await switchOf("ChatGPT")).toBeChecked();
  });

  it("turns an app off once confirmed, says how many connections ended, and reads the sessions again", async () => {
    const { refreshed } = show();
    fireEvent.click(await switchOf("ChatGPT"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.setApp).toHaveBeenCalledExactlyOnceWith("chatgpt", false);
    expect(toast.success).toHaveBeenCalledWith(
      "ChatGPT turned off. 2 connections ended.",
    );
    expect(await switchOf("ChatGPT")).not.toBeChecked();
    expect(refreshed()).toEqual(["org-mcp-apps", "agent-sessions"]);
  });

  it("shows a refusal in the dialog, which stays open", async () => {
    api.setApp.mockRejectedValue(
      new V2ApiError({
        status: 403,
        code: "forbidden",
        message: "Only an admin can change which apps may connect.",
        details: [],
        requestId: "req-9",
      }),
    );
    show();
    fireEvent.click(await switchOf("Claude"));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn off" }));
    expect(
      await within(dialog).findByText(
        /Only an admin can change which apps may connect/,
      ),
    ).toBeVisible();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("shows a member the switches, off limits, and says why", async () => {
    viewer.role = "member";
    show();
    expect(await switchOf("ChatGPT")).toBeDisabled();
    expect(screen.getByText(ADMINS_CHANGE_THESE)).toBeVisible();
  });

  it("offers to try again when the apps cannot be read", async () => {
    // The read tries once more by itself before it gives up.
    api.apps
      .mockRejectedValueOnce(new Error("down"))
      .mockRejectedValueOnce(new Error("down"));
    show();
    expect(
      await screen.findByText("Could not load the chat apps"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await switchOf("ChatGPT")).toBeChecked();
  });
});
