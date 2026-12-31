// @vitest-environment jsdom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service, ServiceListFilter } from "@/lib/api/v2-services";
import type {
  SourceConnectInput,
  SourceDetails,
  SourceProblem,
  VaultSource,
} from "@/lib/api/v2-sources";

// A vault's Secret managers page over the `/v2` client, which is faked.

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/o/o1/v/v1/secret-managers",
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const api = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<VaultSource>>>(),
  get: vi.fn<(id: string) => Promise<SourceDetails>>(),
  connect:
    vi.fn<
      (vaultId: string, input: SourceConnectInput) => Promise<VaultSource>
    >(),
  disconnect: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-sources", () => api);

const servicesApi = vi.hoisted(() => ({
  list: vi.fn<
    (
      vaultId: string,
      options?: ServiceListFilter & { cursor?: string | null },
    ) => Promise<V2Page<Service>>
  >(),
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  ...servicesApi,
}));

const { SecretManagers } = await import("./secret-managers");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aService } = await import("@/lib/screens/services/service-fixtures");

const TOKEN = "ops_planted-service-account-token-0123456789";
// The shape of a Bitwarden access token, its seed the bytes 0 to 15. Put
// together here, so the file holds no key-shaped literal.
const SEED = btoa(String.fromCharCode(...Array(16).keys()));
const ACCESS_TOKEN = `0.00000000-0000-4000-8000-000000000001.plantedClientSecret0123456789:${SEED}`;

const source = (provider: string, usedBy = 0): VaultSource => ({
  id: `src-${provider}`,
  provider,
  name: null,
  status: "paired",
  capabilities: { browse: true, search: false },
  usedBy,
  sessionsCanList: false,
  lastConnectedAt: null,
  createdAt: "2026-11-04T10:00:00.000Z",
});

const live = (
  row: VaultSource,
  problem: SourceProblem | null = null,
): SourceDetails => ({
  ...row,
  live: { connected: problem === null, problem },
});

const page = <T,>(rows: T[]): V2Page<T> => ({ data: rows, nextCursor: null });

const refusal = (status: number, issue?: string) =>
  new V2ApiError({
    status,
    code: null,
    message: `planted words ${TOKEN}`,
    details: issue ? [{ field: "body", issue, message: TOKEN }] : [],
    requestId: "req-1",
  });

const show = (canManage = true) => {
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <SecretManagers orgId="o1" vault={{ id: "v1", canManage }} />
    </QueryClientProvider>,
  );
  return user;
};

const row = async (name: string) =>
  within(
    (await screen.findByRole("heading", { name })).closest("li") ??
      document.body,
  );

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  servicesApi.list.mockReset();
});

describe("the page", () => {
  it("lists every secret manager: a connected one with its keys, one to connect", async () => {
    api.list.mockResolvedValue(page([source("onepassword", 3)]));
    api.get.mockResolvedValue(live(source("onepassword", 3)));
    show();
    const onePassword = await row("1Password");
    expect(await onePassword.findByText("Connected")).toBeInTheDocument();
    expect(
      onePassword.getByText(/^Connected \d+ Nov 2026/),
    ).toBeInTheDocument();
    expect(onePassword.getByRole("link", { name: "3 keys" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?source=onepassword",
    );
    const bitwarden = await row("Bitwarden");
    expect(bitwarden.getByText("Not connected")).toBeInTheDocument();
    expect(
      bitwarden.getByRole("button", { name: "Connect Bitwarden" }),
    ).toBeInTheDocument();
    expect(api.list).toHaveBeenCalledWith("v1");
    // Only a connected one is asked how it stands.
    expect(api.get).toHaveBeenCalledTimes(1);
    expect(api.get).toHaveBeenCalledWith("src-onepassword");
  });

  it("links no keys when none use it", async () => {
    api.list.mockResolvedValue(page([source("bitwarden")]));
    api.get.mockResolvedValue(live(source("bitwarden")));
    show();
    const bitwarden = await row("Bitwarden");
    expect(bitwarden.getByText(/No keys$/)).toBeInTheDocument();
    expect(bitwarden.queryByRole("link")).toBeNull();
  });

  it("names a live problem, says what to do, and checks again when asked", async () => {
    api.list.mockResolvedValue(page([source("bitwarden")]));
    api.get.mockResolvedValueOnce(live(source("bitwarden"), "rejected"));
    const user = show();
    const bitwarden = await row("Bitwarden");
    expect(await bitwarden.findByText("Rejected")).toBeInTheDocument();
    const hint =
      "This connection no longer works. Reconnect with an access token.";
    expect(bitwarden.getByText(hint)).toBeInTheDocument();
    api.get.mockResolvedValueOnce(live(source("bitwarden")));
    await user.click(
      bitwarden.getByRole("button", { name: "Check again: Bitwarden" }),
    );
    expect(await bitwarden.findByText("Connected")).toBeInTheDocument();
    expect(bitwarden.queryByText(hint)).toBeNull();
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("says Not checked when the check itself fails", async () => {
    api.list.mockResolvedValue(page([source("onepassword")]));
    api.get.mockRejectedValue(refusal(500));
    show();
    const onePassword = await row("1Password");
    expect(await onePassword.findByText("Not checked")).toBeInTheDocument();
    expect(
      onePassword.getByRole("button", { name: "Check again: 1Password" }),
    ).toBeInTheDocument();
  });

  it("shows the state but no changes to a person who cannot manage the vault", async () => {
    api.list.mockResolvedValue(page([source("onepassword", 1)]));
    api.get.mockResolvedValue(live(source("onepassword", 1), "rejected"));
    show(false);
    const onePassword = await row("1Password");
    expect(await onePassword.findByText("Rejected")).toBeInTheDocument();
    for (const name of [
      "Reconnect 1Password",
      "Disconnect 1Password",
      "Connect Bitwarden",
    ]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
    expect(
      screen.getByText(
        "Only people who manage this vault can connect or disconnect.",
      ),
    ).toBeInTheDocument();
  });

  it("offers a retry when the list cannot be read", async () => {
    api.list.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText("Could not load this vault's secret managers"),
    ).toBeInTheDocument();
  });
});

describe("connecting", () => {
  it("sends the 1Password token for this vault, warns of its reach, and reads again", async () => {
    api.list.mockResolvedValue(page([]));
    api.connect.mockResolvedValue(source("onepassword"));
    const user = show();
    await user.click(
      await screen.findByRole("button", { name: "Connect 1Password" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByRole("heading", { name: "Connect 1Password" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(
        "Anyone who manages this vault can use what this account can read.",
      ),
    ).toBeInTheDocument();
    await user.type(dialog.getByLabelText("Service account token"), TOKEN);
    await user.click(dialog.getByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(api.connect).toHaveBeenCalledWith("v1", {
        provider: "onepassword",
        serviceAccountToken: TOKEN,
      }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
  });

  it("sends the Bitwarden access token", async () => {
    api.list.mockResolvedValue(page([]));
    api.connect.mockResolvedValue(source("bitwarden"));
    const user = show();
    await user.click(
      await screen.findByRole("button", { name: "Connect Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await user.type(dialog.getByLabelText("Access token"), ACCESS_TOKEN);
    await user.click(dialog.getByRole("button", { name: "Connect" }));
    await waitFor(() =>
      expect(api.connect).toHaveBeenCalledWith("v1", {
        provider: "bitwarden",
        accessToken: ACCESS_TOKEN,
      }),
    );
  });

  it("reconnects a connected one through the same form", async () => {
    api.list.mockResolvedValue(page([source("onepassword")]));
    api.get.mockResolvedValue(live(source("onepassword"), "rejected"));
    api.connect.mockResolvedValue(source("onepassword"));
    const user = show();
    await user.click(
      await screen.findByRole("button", { name: "Reconnect 1Password" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByRole("heading", { name: "Reconnect 1Password" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(
        "Replaces the current connection. Keys stop working if the new token cannot read their values.",
      ),
    ).toBeInTheDocument();
    await user.type(dialog.getByLabelText("Service account token"), TOKEN);
    await user.click(dialog.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(api.connect).toHaveBeenCalledTimes(1));
  });

  it("on a rejected token: stays open with one fixed sentence that never repeats it", async () => {
    api.list.mockResolvedValue(page([]));
    api.connect.mockRejectedValue(refusal(422, "connection_rejected"));
    const user = show();
    await user.click(
      await screen.findByRole("button", { name: "Connect 1Password" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await user.type(dialog.getByLabelText("Service account token"), TOKEN);
    await user.click(dialog.getByRole("button", { name: "Connect" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "1Password did not accept this token.",
    );
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("drops what was typed when the dialog closes", async () => {
    api.list.mockResolvedValue(page([]));
    const user = show();
    const open = await screen.findByRole("button", {
      name: "Connect 1Password",
    });
    await user.click(open);
    const dialog = within(await screen.findByRole("dialog"));
    await user.type(dialog.getByLabelText("Service account token"), TOKEN);
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(open).toHaveFocus());
    await user.click(open);
    expect(
      within(await screen.findByRole("dialog")).getByLabelText(
        "Service account token",
      ),
    ).toHaveValue("");
  });

  it("cannot be closed while the API has not answered, so a late reconnect never outlives it", async () => {
    api.list.mockResolvedValue(page([source("onepassword")]));
    api.get.mockResolvedValue(live(source("onepassword")));
    let answer: (row: VaultSource) => void = () => undefined;
    api.connect.mockReturnValue(
      new Promise<VaultSource>((resolve) => {
        answer = resolve;
      }),
    );
    const user = show();
    await user.click(
      await screen.findByRole("button", { name: "Reconnect 1Password" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await user.type(dialog.getByLabelText("Service account token"), TOKEN);
    // Connect twice and Escape in the same instant, before any render.
    const connectButton = dialog.getByRole("button", { name: "Connect" });
    fireEvent.click(connectButton);
    fireEvent.click(connectButton);
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await waitFor(() => expect(api.connect).toHaveBeenCalledTimes(1));
    await user.keyboard("{Escape}");
    await user.click(dialog.getByRole("button", { name: "Close" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    answer(source("onepassword"));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.connect).toHaveBeenCalledTimes(1);
  });
});

describe("disconnecting", () => {
  it("asks first, naming the keys that stop, then disconnects this one", async () => {
    api.list
      .mockResolvedValueOnce(page([source("onepassword", 2)]))
      .mockResolvedValue(page([]));
    api.get.mockResolvedValue(live(source("onepassword", 2)));
    servicesApi.list.mockResolvedValue(
      page([
        aService({ id: "k1", name: "OpenAI" }),
        aService({ id: "k2", name: "Stripe" }),
      ]),
    );
    api.disconnect.mockResolvedValue(undefined);
    const user = show();
    await user.click(
      await screen.findByRole("button", { name: "Disconnect 1Password" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText("Disconnect 1Password?")).toBeInTheDocument();
    expect(
      await dialog.findByText(
        "OpenAI and Stripe stop working until you reconnect.",
      ),
    ).toBeInTheDocument();
    expect(servicesApi.list).toHaveBeenCalledWith("v1", {
      source: "onepassword",
      cursor: null,
    });
    expect(api.disconnect).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Disconnect" }));
    await waitFor(() =>
      expect(api.disconnect).toHaveBeenCalledWith("src-onepassword"),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    // Its own button went with it: the keyboard is on Connect.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Connect 1Password" }),
      ).toHaveFocus(),
    );
  });

  it("reads no keys when none use it", async () => {
    api.list.mockResolvedValue(page([source("bitwarden")]));
    api.get.mockResolvedValue(live(source("bitwarden")));
    const user = show();
    await user.click(
      await screen.findByRole("button", { name: "Disconnect Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(dialog.getByText("No keys use it.")).toBeInTheDocument();
    expect(servicesApi.list).not.toHaveBeenCalled();
  });

  it("says when it cannot name the keys, keeps their count, and reads them again", async () => {
    api.list.mockResolvedValue(page([source("onepassword", 2)]));
    api.get.mockResolvedValue(live(source("onepassword", 2)));
    servicesApi.list
      .mockRejectedValueOnce(refusal(403))
      .mockResolvedValue(
        page([
          aService({ id: "k1", name: "OpenAI" }),
          aService({ id: "k2", name: "Stripe" }),
        ]),
      );
    const user = show();
    await user.click(
      await screen.findByRole("button", { name: "Disconnect 1Password" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      await dialog.findByText("Could not list which keys."),
    ).toBeInTheDocument();
    expect(
      dialog.getByText("2 keys stop working until you reconnect."),
    ).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Try again" }));
    expect(
      await dialog.findByText(
        "OpenAI and Stripe stop working until you reconnect.",
      ),
    ).toBeInTheDocument();
    expect(dialog.queryByText("Could not list which keys.")).toBeNull();
  });

  it("on a failure: stays open with one fixed sentence", async () => {
    api.list.mockResolvedValue(page([source("bitwarden")]));
    api.get.mockResolvedValue(live(source("bitwarden")));
    api.disconnect.mockRejectedValue(refusal(500));
    const user = show();
    await user.click(
      await screen.findByRole("button", { name: "Disconnect Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    await user.click(dialog.getByRole("button", { name: "Disconnect" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "Could not disconnect Bitwarden. Try again.",
    );
  });
});
