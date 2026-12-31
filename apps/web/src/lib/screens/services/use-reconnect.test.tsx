// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { ReconnectVerb } from "./reconnect-app-dialog";

// Signing in to an app again, by what was pressed: the words of each verb,
// and what is read again once the window says it is done.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/o/o1/v/v1/services/svc1",
  useParams: () => ({ orgId: "o1", vaultId: "v1" }),
  useSearchParams: () => new URLSearchParams(),
}));

const popup = vi.hoisted(() => ({
  open: vi.fn<(app: string, scope: object) => Window | null>(),
}));
vi.mock("@/lib/connect-popup", () => ({ openConnectPopup: popup.open }));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const { toast } = await import("sonner");
const { useReconnect } = await import("./use-reconnect");

const SERVICE = { id: "svc1", name: "Work mail", app: "gmail", vaultId: "v1" };

const Opener = ({ verb }: { verb?: ReconnectVerb }) => {
  const { start, dialog } = useReconnect({
    service: SERVICE,
    appName: "Gmail",
    signsIn: true,
    verb,
  });
  return (
    <>
      <button type="button" onClick={(event) => start?.(event.currentTarget)}>
        Open
      </button>
      {dialog}
    </>
  );
};

/** The dialog after its press, over a cache that holds the service's
 *  permissions. */
const open = async (verb?: ReconnectVerb) => {
  const client = new QueryClient();
  popup.open.mockReturnValue({
    closed: false,
    focus: vi.fn(),
  } as unknown as Window);
  render(
    <QueryClientProvider client={client}>
      <Opener verb={verb} />
    </QueryClientProvider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Open" }));
  await screen.findByRole("alertdialog");
  const permissions = queryKeysFor({}).v2.permissions.detail(SERVICE.id);
  client.setQueryData(permissions, {});
  return { client, permissions };
};

const connected = (provider = "gmail") =>
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      data: { type: "app-connected", provider },
    }),
  );

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("useReconnect", () => {
  it("Add permissions says what the sign-in is for, and that nothing else changes", async () => {
    const { client, permissions } = await open("Add permissions");
    expect(popup.open.mock.calls).toEqual([
      ["gmail", { connectionId: "svc1", vaultId: "v1" }],
    ]);
    expect(
      screen.getByRole("heading", { name: "Add permissions to “Work mail”" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Sign in to Gmail again and tick the permissions you want to add. Nothing else about the service changes.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/only the credentials are replaced/)).toBeNull();
    connected();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Gmail permissions updated");
    expect(client.getQueryState(permissions)?.isInvalidated).toBe(true);
  });

  it("Add permissions is the first word on its button when a link opened the dialog", async () => {
    const Asked = () =>
      useReconnect({
        service: SERVICE,
        appName: "Gmail",
        signsIn: true,
        verb: "Add permissions",
        asked: true,
      }).dialog;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <Asked />
      </QueryClientProvider>,
    );
    expect(
      await screen.findByRole("button", { name: "Add permissions" }),
    ).toBeEnabled();
    expect(popup.open).not.toHaveBeenCalled();
  });

  it("a plain Reconnect keeps its words, and reads the permissions again too", async () => {
    const { client, permissions } = await open();
    expect(
      screen.getByRole("heading", { name: "Reconnect “Work mail”" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Sign in to Gmail again. The service, its permissions and the agent sessions using it stay as they are: only the credentials are replaced.",
      ),
    ).toBeVisible();
    connected();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Gmail reconnected");
    expect(client.getQueryState(permissions)?.isInvalidated).toBe(true);
  });

  // After a partial sign-in the window stays open and offers the sign-in
  // again. Its dialog here closed on the first answer.
  it("reads the permissions again on a later answer of the same window, with no second toast", async () => {
    const { client, permissions } = await open("Add permissions");
    connected();
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    // Read again since: fresh.
    client.setQueryData(permissions, {});
    expect(client.getQueryState(permissions)?.isInvalidated).toBe(false);

    // Another app's window is not this service's answer.
    connected("slack");
    expect(client.getQueryState(permissions)?.isInvalidated).toBe(false);

    connected();
    expect(client.getQueryState(permissions)?.isInvalidated).toBe(true);
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("reads nothing again before a sign-in was started from here", () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <Opener />
      </QueryClientProvider>,
    );
    const permissions = queryKeysFor({}).v2.permissions.detail(SERVICE.id);
    client.setQueryData(permissions, {});
    connected();
    expect(client.getQueryState(permissions)?.isInvalidated).toBe(false);
  });
});
