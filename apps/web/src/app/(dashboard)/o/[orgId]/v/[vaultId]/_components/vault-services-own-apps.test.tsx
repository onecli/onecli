// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type { Service } from "@/lib/api/v2-services";
import type { OrgAppSummary } from "@/lib/api/v2-org-apps";
import type { Vault } from "@/lib/api/v2-vaults";

// A vault's page and the way from its Add service to the settings of an app's
// OAuth app: the page reads the organization's own apps, and only once Add
// service is open.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/o/o1/v/v1/services",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
  pick: vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
  // The page's rename and delete dialogs read these when they are drawn.
  rename: vi.fn<(id: string, name: string) => Promise<Vault>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const servicesApi = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<Service>>>(),
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  ...servicesApi,
}));

const appsApi = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<App>>>(),
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: appsApi.list,
}));

const ownApi = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<OrgAppSummary>>>(),
}));
vi.mock("@/lib/api/v2-org-apps", () => ownApi);

// What an agent asked for on the vault: its own test file covers the card.
// Here the vault has none.
vi.mock("@/lib/api/v2-requested-services", () => ({
  list: vi.fn(async () => []),
}));

vi.mock("@/lib/api/v2-usage", () => ({
  vaultNames: vi.fn(async () => []),
}));

vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: () => null,
}));
// The request link of this build. Pinned, so the run reads the same
// whatever the environment sets. Its tile is a link whose name ends in
// "GitHub", so an app's tile is looked up by the start of its name.
vi.mock("@/lib/components/request-app-slot", async () => {
  const { LocalRequestAppSlot } =
    await import("@/lib/components/request-app-slot-local");
  return { RequestAppSlot: LocalRequestAppSlot };
});

const { VaultServicesScreen } = await import("./vault-services-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

const VAULT: Vault = aVault({
  sessionCount: 2,
});

const app = (id: string, name: string, over: Partial<App> = {}): App => ({
  id,
  name,
  description: `What ${name} does.`,
  icon: "/icons/app.svg",
  darkIcon: null,
  connection: "oauth",
  database: false,
  setup: "ready",
  available: true,
  ...over,
});

const own = (
  provider: string,
  over: Partial<OrgAppSummary> = {},
): OrgAppSummary => ({
  provider,
  name: provider,
  icon: `/icons/${provider}.svg`,
  darkIcon: null,
  group: null,
  hint: null,
  fields: [],
  configured: false,
  enabled: false,
  hasClientSecret: false,
  serverApp: true,
  ...over,
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "Not for you.",
    details: [],
    requestId: "req-7",
  });

/** The page with one app that needs setup and one that can connect. */
const show = async () => {
  vaultsApi.get.mockResolvedValue(VAULT);
  vaultsApi.pick.mockResolvedValue({ data: [VAULT], nextCursor: null });
  servicesApi.list.mockResolvedValue({ data: [], nextCursor: null });
  appsApi.list.mockResolvedValue({
    data: [
      app("github", "GitHub", { setup: "needs_setup" }),
      app("slack", "Slack"),
    ],
    nextCursor: null,
  });
  const user = userEvent.setup();
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, retryDelay: 0 } },
        })
      }
    >
      <VaultServicesScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
  const [button] = await screen.findAllByRole("button", {
    name: "Add service",
  });
  if (!button) throw new Error("no Add service button");
  return { user, button };
};

const open = async (
  user: ReturnType<typeof userEvent.setup>,
  button: HTMLElement,
) => {
  await user.click(button);
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByText("GitHub");
  return dialog;
};

afterEach(() => {
  for (const fn of Object.values(vaultsApi)) fn.mockReset();
  servicesApi.list.mockReset();
  appsApi.list.mockReset();
  ownApi.list.mockReset();
});

/** Only what the connect step reads of a window: that it is still open. */
const anOpenWindow = () =>
  ({ closed: false, focus: vi.fn() }) as unknown as Window;

describe("a vault: Add service and the settings of an app's OAuth app", () => {
  it("reads the organization's own apps only once Add service is open", async () => {
    ownApi.list.mockResolvedValue({ data: [], nextCursor: null });
    const { user, button } = await show();
    await screen.findByText("No services yet");
    expect(ownApi.list).not.toHaveBeenCalled();
    await open(user, button);
    await waitFor(() => expect(ownApi.list).toHaveBeenCalledTimes(1));
  });

  it("links an app that needs setup, and a picked app's line, to this organization's settings", async () => {
    ownApi.list.mockResolvedValue({
      data: [own("github", { serverApp: false }), own("slack")],
      nextCursor: null,
    });
    const { user, button } = await show();
    const dialog = await open(user, button);
    expect(
      await dialog.findByRole("link", { name: /^GitHub, needs setup/i }),
    ).toHaveAttribute("href", "/o/o1/settings/apps/github");

    // Connect opens the window at once, and the step that waits on it
    // shows the line.
    const opened = vi.spyOn(window, "open").mockReturnValue(anOpenWindow());
    await user.click(dialog.getByRole("button", { name: /^Slack/ }));
    await user.click(dialog.getByRole("button", { name: "Connect" }));
    expect(opened).toHaveBeenCalledTimes(1);
    expect(dialog.getByText(/Uses OneCLI's OAuth app\./)).toBeInTheDocument();
    expect(dialog.getByRole("link", { name: "Use your own" })).toHaveAttribute(
      "href",
      "/o/o1/settings/apps/slack",
    );
    opened.mockRestore();
  });

  it.each([403, 404])(
    "a person the API refuses (%i) sees Add service with no way to the settings",
    async (status) => {
      ownApi.list.mockRejectedValue(refusal(status));
      const { user, button } = await show();
      const dialog = await open(user, button);
      await waitFor(() => expect(ownApi.list).toHaveBeenCalledTimes(1));
      // The refusal has settled: nothing asks again, and nothing is drawn.
      await waitFor(() =>
        expect(dialog.queryByRole("link", { name: /^GitHub/ })).toBeNull(),
      );
      // Not a button: nothing to press. It says why in words, not by its
      // dim color alone.
      expect(dialog.queryByRole("button", { name: /^GitHub/ })).toBeNull();
      expect(dialog.getByText("GitHub").closest("li")).toHaveTextContent(
        "Needs setup",
      );
      expect(dialog.queryByText(/Choose the app to add one/)).toBeNull();
      expect(dialog.queryByText("Not for you.")).toBeNull();
      expect(dialog.queryByText(/req-7/)).toBeNull();

      const opened = vi.spyOn(window, "open").mockReturnValue(anOpenWindow());
      await user.click(dialog.getByRole("button", { name: /^Slack/ }));
      await user.click(dialog.getByRole("button", { name: "Connect" }));
      expect(
        dialog.getByRole("button", { name: "Show the window" }),
      ).toBeInTheDocument();
      expect(dialog.queryByText(/OAuth app\./)).toBeNull();
      expect(dialog.queryByRole("link", { name: "Use your own" })).toBeNull();
      expect(ownApi.list).toHaveBeenCalledTimes(1);
      opened.mockRestore();
    },
  );

  it("shows no link for an app the organization's own apps do not hold", async () => {
    ownApi.list.mockResolvedValue({
      data: [own("github", { serverApp: false })],
      nextCursor: null,
    });
    const { user, button } = await show();
    const dialog = await open(user, button);
    await dialog.findByRole("link", { name: /^GitHub, needs setup/i });
    await user.click(dialog.getByRole("button", { name: /^Slack/ }));
    expect(dialog.queryByRole("link", { name: "Use your own" })).toBeNull();
  });
});
