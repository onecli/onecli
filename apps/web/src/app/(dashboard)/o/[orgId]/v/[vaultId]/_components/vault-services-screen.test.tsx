// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type {
  Service,
  ServicePermissions,
  PermissionsWrite,
} from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";
import type { Vault } from "@/lib/api/v2-vaults";

// The address the screen reads and moves. The router (a real navigation)
// and the shallow pair (a move in place) are apart: see the stand-in.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(
    nav,
    "/o/o1/v/v1/services",
  ),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
  rename: vi.fn<(id: string, name: string) => Promise<Vault>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  setLogo: vi.fn<(id: string, file: Blob) => Promise<{ logoUrl: string }>>(),
  removeLogo: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

// jsdom loads no image: a new one counts as in the cache at once.
vi.mock("@/lib/preload-image", () => ({ preloadImage: async () => {} }));

const servicesApi = vi.hoisted(() => ({
  list: vi.fn<
    (vaultId: string, cursor?: string | null) => Promise<V2Page<Service>>
  >(),
  listDeleted:
    vi.fn<
      (vaultId: string, cursor?: string | null) => Promise<V2Page<Service>>
    >(),
  restore: vi.fn<(id: string) => Promise<Service>>(),
  destroy: vi.fn<(id: string) => Promise<void>>(),
  permissions: vi.fn<(id: string) => Promise<ServicePermissions>>(),
  putPermissions:
    vi.fn<
      (id: string, write: PermissionsWrite) => Promise<ServicePermissions>
    >(),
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

// Add service reads the organization's own OAuth apps once it is open. None
// here: its own test file covers what that read gives.
vi.mock("@/lib/api/v2-org-apps", () => ({
  list: vi.fn(async () => ({ data: [], nextCursor: null })),
}));

const activityApi = vi.hoisted(() => ({
  list: vi.fn(),
}));
vi.mock("@/lib/api/v2-activity", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-activity")>()),
  list: activityApi.list,
}));
vi.mock("@/lib/api/v2-usage", () => ({
  vaultNames: vi.fn(async () => []),
  sessionNames: vi.fn(async () => []),
}));

// The services an admin shared with the vault: their own test file covers
// the section. Here, only where it sits and which vault it is told.
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: ({ vault }: { vault: { id: string; name: string } }) => (
    <p>
      Shared with {vault.id} ({vault.name})
    </p>
  ),
}));

const { VaultServicesScreen } = await import("./vault-services-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

const VAULT: Vault = aVault({
  sessionCount: 2,
  serviceCount: 3,
});

const service = (n: number, over: Partial<Service> = {}): Service =>
  aService({ id: `svc${n}`, name: `Service ${n}`, ...over });

const page = (data: Service[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "Vault not found.",
    details: [],
    requestId: "req-7",
  });

const show = (search = "") => {
  nav.start(search);
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <VaultServicesScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
};

const rowFor = (name: string) => {
  const row = screen.getByRole("link", { name }).closest("tr");
  if (!row) throw new Error(`no row for ${name}`);
  return within(row);
};

afterEach(() => {
  vi.useRealTimers();
  for (const fn of Object.values(vaultsApi)) fn.mockReset();
  servicesApi.list.mockReset();
  servicesApi.listDeleted.mockReset();
  servicesApi.restore.mockReset();
  servicesApi.destroy.mockReset();
  servicesApi.permissions.mockReset();
  servicesApi.putPermissions.mockReset();
  appsApi.list.mockReset();
  nav.reset();
});

describe("a vault: reading", () => {
  it("shows a skeleton, then the page's title and the vault's services", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(1)]));
    show();
    expect(screen.getByText("Loading services")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 1, name: "Services" }),
    ).toBeInTheDocument();
    expect(vaultsApi.get).toHaveBeenCalledWith("v1");
    // A page of the vault, not a tab of it: the sidebar holds the others.
    expect(screen.queryByRole("tab")).toBeNull();
    expect(
      await screen.findByRole("link", { name: "Service 1" }),
    ).toBeInTheDocument();
  });

  it("shows what the organization shares with the vault under its own services", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(1)]));
    show();
    expect(
      await screen.findByText("Shared with v1 (Engineering)"),
    ).toBeInTheDocument();
  });

  it("lists the services, each with a link built from its id, its kind, hosts and a Manage button", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    appsApi.list.mockResolvedValue({
      data: [
        {
          id: "github",
          name: "GitHub",
          description: "Code.",
          icon: "/icons/github.svg",
          darkIcon: null,
          connection: "oauth",
          database: false,
          setup: "ready",
          available: true,
        },
      ],
      nextCursor: null,
    });
    servicesApi.list.mockResolvedValue(
      page([
        service(1, { name: "Stripe test key" }),
        service(2, {
          name: "GitHub",
          kind: "app",
          app: "github",
          hosts: ["api.github.com", "github.com", "uploads.github.com"],
          permissionSummary: { service: "ask", allow: 12, ask: 3, never: 2 },
        }),
        service(3, {
          name: "Claude",
          kind: "llm_key",
          app: "anthropic",
          permissionSummary: { service: "never", allow: 0, ask: 0, never: 0 },
        }),
      ]),
    );
    show();
    expect(
      await screen.findByRole("link", { name: "Stripe test key" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services/svc1");
    expect(servicesApi.list).toHaveBeenCalledWith("v1", null, null);
    // Three columns: no "Last used" in the list.
    expect(
      screen.getAllByRole("columnheader").map((h) => h.textContent),
    ).toEqual(["Service", "Works on", "Permissions"]);

    const key = rowFor("Stripe test key");
    expect(key.getByText("API key")).toBeInTheDocument();
    expect(key.getByText("api.stripe.com")).toBeInTheDocument();
    expect(
      key.getByRole("button", {
        name: "Manage permissions of Stripe test key",
      }),
    ).toHaveTextContent("Manage");

    const app = rowFor("GitHub");
    // The app's name and mark come from the catalogue, read once an app
    // row is on the page.
    expect(
      await app.findByText("GitHub", { selector: "span" }),
    ).toBeInTheDocument();
    expect(app.queryByText("Connected app")).toBeNull();
    expect(
      screen
        .getByRole("link", { name: "GitHub" })
        .closest("tr")
        ?.querySelector("img"),
    ).toHaveAttribute("src", expect.stringContaining("github.svg"));
    expect(
      app.getByText("api.github.com, github.com and 1 more"),
    ).toBeInTheDocument();
    expect(app.queryByText("12 allowed, 3 need approval, 2 never")).toBeNull();

    const llm = rowFor("Claude");
    expect(llm.getByText("LLM key")).toBeInTheDocument();
    expect(llm.queryByText("Never")).toBeNull();
  });

  it("orders the rows by kind, apps then LLM keys then API keys, then by app and name", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    servicesApi.list.mockResolvedValue(
      page([
        service(1, { name: "zebra key" }),
        service(2, { name: "Zed", kind: "llm_key", app: "openai" }),
        service(3, { name: "Slack", kind: "app", app: "slack" }),
        service(4, { name: "Alpha key" }),
        service(5, { name: "GitHub", kind: "app", app: "github" }),
        service(6, { name: "claude 2", kind: "llm_key", app: "anthropic" }),
        service(7, { name: "Claude 1", kind: "llm_key", app: "anthropic" }),
      ]),
    );
    show();
    await screen.findByRole("link", { name: "Slack" });
    const names = screen
      .getAllByRole("row")
      .slice(1)
      .map((row) => within(row).getByRole("link").textContent);
    // Apps by app, LLM keys by provider then name, API keys by name.
    expect(names).toEqual([
      "GitHub",
      "Slack",
      "Claude 1",
      "claude 2",
      "Zed",
      "Alpha key",
      "zebra key",
    ]);
  });

  it("does not ask for the apps while no row is an app", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(1)]));
    show();
    await screen.findByRole("link", { name: "Service 1" });
    expect(appsApi.list).not.toHaveBeenCalled();
  });

  it("keeps the rows' skeleton until the apps catalogue is in, so an app never shows a key before its mark", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(
      page([service(2, { name: "GitHub", kind: "app", app: "github" })]),
    );
    let answer: (apps: V2Page<App>) => void = () => {};
    appsApi.list.mockReturnValue(
      new Promise<V2Page<App>>((resolve) => {
        answer = resolve;
      }),
    );
    show();
    await waitFor(() => expect(appsApi.list).toHaveBeenCalled());
    expect(screen.getByText("Loading services")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "GitHub" })).toBeNull();
    answer({
      data: [
        {
          id: "github",
          name: "GitHub",
          description: "Code.",
          icon: "/icons/github.svg",
          darkIcon: null,
          connection: "oauth",
          database: false,
          setup: "ready",
          available: true,
        },
      ],
      nextCursor: null,
    });
    const link = await screen.findByRole("link", { name: "GitHub" });
    expect(link.closest("tr")?.querySelector("img")).toHaveAttribute(
      "src",
      expect.stringContaining("github.svg"),
    );
  });

  describe("Manage", () => {
    it("opens a sheet with an app's tools in groups, and Save only once something changed", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      servicesApi.list.mockResolvedValue(
        page([service(2, { name: "GitHub", kind: "app", app: "github" })]),
      );
      servicesApi.permissions.mockResolvedValue({
        service: "ask",
        tools: [
          {
            tool: "list_repos",
            name: "List repositories",
            description: "Repositories the token can see.",
            class: "read",
            level: "allow",
          },
          { tool: "create_issue", class: "write", level: "ask" },
        ],
      });
      servicesApi.putPermissions.mockImplementation(async (_id, write) => ({
        service: write.service,
        tools: [
          { tool: "list_repos", class: "read", level: "allow" },
          { tool: "create_issue", class: "write", level: "allow" },
        ],
      }));
      show();
      await userEvent.click(
        await screen.findByRole("button", {
          name: "Manage permissions of GitHub",
        }),
      );
      const sheet = within(await screen.findByRole("dialog"));
      expect(
        sheet.getByRole("heading", { name: "Manage permissions · GitHub" }),
      ).toBeInTheDocument();
      expect(
        sheet.getByText(
          "Applies to every agent session on Engineering, from its next request after you save.",
        ),
      ).toBeInTheDocument();
      expect(servicesApi.permissions).toHaveBeenCalledWith("svc2");
      expect(
        await sheet.findByRole("button", {
          name: "Read-only: Always allow. Set all",
        }),
      ).toBeInTheDocument();
      expect(
        sheet.getByRole("button", {
          name: "Write / delete: Needs approval. Set all",
        }),
      ).toBeInTheDocument();
      expect(sheet.getByText("create_issue")).toBeInTheDocument();
      // A tool the API names shows its name and what it does; one it does
      // not shows its id. No search and no on/off switch above the list.
      expect(sheet.getByText("List repositories")).toBeInTheDocument();
      expect(
        sheet.getByText("Repositories the token can see."),
      ).toBeInTheDocument();
      expect(sheet.queryByText("list_repos")).toBeNull();
      expect(sheet.queryByRole("searchbox")).toBeNull();
      expect(sheet.queryByRole("switch")).toBeNull();
      expect(
        within(sheet.getByRole("region", { name: "Read-only" })).getByLabelText(
          "1 tool",
        ),
      ).toHaveTextContent("1");
      const save = sheet.getByRole("button", { name: "Save" });
      expect(save).toBeDisabled();

      const row = within(sheet.getByRole("group", { name: "create_issue" }));
      await userEvent.click(row.getByRole("radio", { name: "Always allow" }));
      expect(save).toBeEnabled();
      await userEvent.click(save);
      await waitFor(() =>
        expect(servicesApi.putPermissions).toHaveBeenCalledWith("svc2", {
          service: "ask",
          tools: [
            { tool: "list_repos", level: "allow" },
            { tool: "create_issue", level: "allow" },
          ],
        }),
      );
      await waitFor(() => expect(save).toBeDisabled());
    });

    it("shows a key's one level, and Cancel with nothing changed closes the sheet", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(
        page([
          service(3, { name: "Claude", kind: "llm_key", app: "anthropic" }),
        ]),
      );
      servicesApi.permissions.mockResolvedValue({
        service: "allow",
        tools: [],
      });
      show();
      const button = await screen.findByRole("button", {
        name: "Manage permissions of Claude",
      });
      await userEvent.click(button);
      const sheet = within(await screen.findByRole("dialog"));
      expect(
        await sheet.findByText("Every request that uses this key."),
      ).toBeInTheDocument();
      expect(
        sheet.getByRole("group", {
          name: "What agents may do with Claude",
        }),
      ).toBeInTheDocument();
      expect(sheet.getByRole("button", { name: "Save" })).toBeDisabled();
      await userEvent.click(sheet.getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      await waitFor(() => expect(button).toHaveFocus());
    });
  });

  it("says in words when an app needs signing in again or is disconnected", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(
      page([
        service(1, { name: "Slack", kind: "app", state: "reauth_required" }),
        service(2, { name: "Linear", kind: "app", state: "disconnected" }),
        service(3, { name: "Notion", kind: "app" }),
      ]),
    );
    // App rows wait for the apps catalogue: an empty one, not a failed read.
    appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    show();
    await screen.findByRole("link", { name: "Slack" });
    expect(rowFor("Slack").getByText("Sign in again")).toBeInTheDocument();
    expect(rowFor("Linear").getByText("Disconnected")).toBeInTheDocument();
    expect(rowFor("Notion").queryByText("Sign in again")).toBeNull();
    expect(rowFor("Notion").queryByText("Disconnected")).toBeNull();
  });

  it("flags a service not used in 90 days, and never a new one", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    const longAgo = new Date(
      Date.now() - 120 * 24 * 60 * 60 * 1000,
    ).toISOString();
    servicesApi.list.mockResolvedValue(
      page([
        service(1, {
          name: "Old key",
          createdAt: longAgo,
          lastUsedAt: longAgo,
        }),
        service(2, { name: "Fresh key", createdAt: new Date().toISOString() }),
        service(3, { name: "Busy key", lastUsedAt: new Date().toISOString() }),
      ]),
    );
    show();
    await screen.findByRole("link", { name: "Old key" });
    expect(
      rowFor("Old key").getByText("Not used in 90 days"),
    ).toBeInTheDocument();
    expect(rowFor("Fresh key").queryByText("Not used in 90 days")).toBeNull();
    expect(rowFor("Busy key").queryByText("Not used in 90 days")).toBeNull();
  });

  it("says what to add when the vault has no services", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    show();
    expect(await screen.findByText("No services yet")).toBeInTheDocument();
    expect(
      screen.getByText(/Add a connected app, an API key or an LLM key/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  describe("Add service", () => {
    const opened = async () => {
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveAccessibleName("Add to a vault");
      // It starts on the vault of the page, by the id in the URL.
      expect(
        within(dialog).getByRole("combobox", { name: "Add to a vault" }),
      ).toHaveTextContent("Engineering");
      return dialog;
    };
    const closed = () =>
      waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );

    it("opens from the header, and gives the keyboard back to its button", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([service(1)]));
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      show();
      const button = await screen.findByRole("button", { name: "Add service" });
      // Only the header offers it while the vault has services.
      expect(
        screen.getAllByRole("button", { name: "Add service" }),
      ).toHaveLength(1);
      await userEvent.click(button);
      await opened();
      await userEvent.keyboard("{Escape}");
      await closed();
      expect(button).toHaveFocus();
    });

    it("opens from an empty vault too, and gives the keyboard back to that button", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([]));
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      show();
      await screen.findByText("No services yet");
      const buttons = screen.getAllByRole("button", { name: "Add service" });
      expect(buttons).toHaveLength(2);
      const inEmpty = buttons[1];
      if (!inEmpty) throw new Error("no Add service in the empty vault");
      await userEvent.click(inEmpty);
      await opened();
      await userEvent.keyboard("{Escape}");
      await closed();
      expect(inEmpty).toHaveFocus();
    });

    it("asks for the apps only once it is open", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([service(1)]));
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      show();
      const button = await screen.findByRole("button", { name: "Add service" });
      await screen.findByRole("link", { name: "Service 1" });
      expect(appsApi.list).not.toHaveBeenCalled();
      await userEvent.click(button);
      await opened();
      await waitFor(() => expect(appsApi.list).toHaveBeenCalledTimes(1));
    });
  });

  // One picture for "does not exist" and "not yours", and for neither does
  // the screen go on to ask for the vault's services.
  it.each([404, 403])(
    "shows Not found for a %i, and never asks for its services",
    async (status) => {
      vaultsApi.get.mockRejectedValue(refusal(status));
      show();
      expect(
        await screen.findByRole("heading", { name: "Not found" }),
      ).toBeInTheDocument();
      expect(screen.queryByText("Vault not found.")).toBeNull();
      expect(screen.queryByText(/req-7/)).toBeNull();
      expect(vaultsApi.get).toHaveBeenCalledTimes(1);
      expect(servicesApi.list).not.toHaveBeenCalled();
    },
  );

  it("shows a failure with its request id, and Try again reads the vault again", async () => {
    vaultsApi.get.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText("Could not load this vault"),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    expect(screen.queryByText("Vault not found.")).toBeNull();

    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(1)]));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "Services" }),
    ).toBeInTheDocument();
  });

  it("keeps the page's header when only the services fail, and retries them in place", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockRejectedValue(refusal(503));
    show();
    expect(
      await screen.findByText("Could not load this vault's services"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { level: 1, name: "Services" }),
    ).toBeInTheDocument();

    servicesApi.list.mockResolvedValue(page([service(1)]));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("link", { name: "Service 1" }),
    ).toBeInTheDocument();
  });
});

describe("a vault: pages of services", () => {
  const first = Array.from({ length: 50 }, (_, i) => service(i + 1));

  it("has no pager for a list that fits one page", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(1)]));
    show();
    await screen.findByRole("link", { name: "Service 1" });
    expect(
      screen.queryByRole("navigation", { name: "Pages of services" }),
    ).toBeNull();
  });

  // A full page of 50 rows, drawn once: what the pager says of it and
  // where it leads.
  it("a full page numbers its rows and links the next", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page(first, "c2"));
    show();
    await screen.findByRole("link", { name: "Service 50" });
    expect(screen.getByText("Showing 1 to 50")).toBeInTheDocument();
    expect(
      within(
        screen.getByRole("navigation", { name: "Pages of services" }),
      ).getByRole("link", { name: "Go to next page" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services?cursor=c2");
  });

  // The walk is about the URL and the reads, not the rows. Its first page
  // has three (the API's cursor says there is more, not the count): with a
  // full 50 the case drew a hundred rows, 3 s of it on a busy machine.
  it("walks to the next page and back, with the cursor in the URL", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockImplementation(async (_vault, cursor) =>
      cursor === "c2"
        ? page([service(51), service(52)])
        : page([service(1), service(2), service(3)], "c2"),
    );
    show();
    await screen.findByRole("link", { name: "Service 1" });
    expect(screen.getByText("Showing 1 to 3")).toBeInTheDocument();
    const pager = within(
      screen.getByRole("navigation", { name: "Pages of services" }),
    );
    expect(
      pager.getByRole("link", { name: "Go to next page" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services?cursor=c2");

    await userEvent.click(pager.getByRole("link", { name: "Go to next page" }));
    // A page of the list is its own history entry, made in place.
    expect(nav.shallow.push.mock.calls).toEqual([
      ["/o/o1/v/v1/services?cursor=c2"],
    ]);
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    // A move in place: a navigation would fetch the page's server render again.
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("link", { name: "Service 51" }),
    ).toBeInTheDocument();
    expect(servicesApi.list).toHaveBeenLastCalledWith("v1", "c2", null);
    expect(screen.getByText("Showing 51 to 52")).toBeInTheDocument();

    const back = within(
      screen.getByRole("navigation", { name: "Pages of services" }),
    ).getByRole("link", { name: "Go to previous page" });
    expect(back).toHaveAttribute("href", "/o/o1/v/v1/services");
    await userEvent.click(back);
    expect(
      await screen.findByRole("link", { name: "Service 1" }),
    ).toBeInTheDocument();
  });

  describe("the kind tabs", () => {
    const tabs = () =>
      within(screen.getByRole("navigation", { name: "Kinds of service" }));

    it("All, Apps, API keys and LLM keys, each its own address, All open", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([service(1)]));
      show();
      await screen.findByRole("link", { name: "Service 1" });
      expect(
        tabs()
          .getAllByRole("link")
          .map((link) => [link.textContent, link.getAttribute("href")]),
      ).toEqual([
        ["All", "/o/o1/v/v1/services"],
        ["Apps", "/o/o1/v/v1/services?kind=app"],
        ["API keys", "/o/o1/v/v1/services?kind=api_key"],
        ["LLM keys", "/o/o1/v/v1/services?kind=llm_key"],
      ]);
      expect(tabs().getByRole("link", { name: "All" })).toHaveAttribute(
        "aria-current",
        "page",
      );
    });

    it("a tab reads its kind alone, and its pages keep the kind", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([service(1)], "c2"));
      show("?kind=api_key");
      await screen.findByRole("link", { name: "Service 1" });
      expect(servicesApi.list).toHaveBeenCalledWith("v1", null, "api_key");
      expect(tabs().getByRole("link", { name: "API keys" })).toHaveAttribute(
        "aria-current",
        "page",
      );
      expect(
        within(
          screen.getByRole("navigation", { name: "Pages of services" }),
        ).getByRole("link", { name: "Go to next page" }),
      ).toHaveAttribute("href", "/o/o1/v/v1/services?kind=api_key&cursor=c2");
    });

    it("a tab with nothing of its kind says so, and the tabs stay", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([]));
      show("?kind=llm_key");
      expect(
        await screen.findByText("No LLM keys in this vault"),
      ).toBeInTheDocument();
      expect(tabs().getAllByRole("link")).toHaveLength(4);
    });

    it.each([
      ["app", "Connect an app", "Connected app"],
      ["api_key", "Add an API key", "API key"],
      ["llm_key", "Add an LLM key", "LLM key"],
    ])(
      "an empty ?kind=%s offers %s, which opens Add service on that kind",
      async (kind, action, dialogTab) => {
        vaultsApi.get.mockResolvedValue(VAULT);
        servicesApi.list.mockResolvedValue(page([]));
        appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
        show(`?kind=${kind}`);
        await userEvent.click(
          await screen.findByRole("button", { name: action }),
        );
        const dialog = within(await screen.findByRole("dialog"));
        expect(dialog.getByRole("tab", { name: dialogTab })).toHaveAttribute(
          "aria-selected",
          "true",
        );
      },
    );

    it.each([
      ["", "Works on"],
      ["?kind=app", "Works on"],
      ["?kind=api_key", "Host"],
      ["?kind=llm_key", "Works on"],
    ])("on %s the second column says %s", async (query, column) => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([service(1)]));
      show(query);
      await screen.findByRole("link", { name: "Service 1" });
      expect(
        screen.getAllByRole("columnheader").map((h) => h.textContent),
      ).toEqual(["Service", column, "Permissions"]);
    });

    it("a tab moves the address in place, and the rows of another kind never read as an empty tab", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([service(1)]));
      show();
      await screen.findByRole("link", { name: "Service 1" });
      let answer: (value: V2Page<Service>) => void = () => {};
      servicesApi.list.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      await userEvent.click(tabs().getByRole("link", { name: "LLM keys" }));
      // No server render: the tab is open at once, and still loading.
      expect(nav.router.push).not.toHaveBeenCalled();
      expect(nav.shallow.push).toHaveBeenCalledWith(
        "/o/o1/v/v1/services?kind=llm_key",
      );
      expect(await screen.findByText("Loading services")).toBeInTheDocument();
      expect(screen.queryByText("No LLM keys in this vault")).toBeNull();
      answer(page([]));
      expect(
        await screen.findByText("No LLM keys in this vault"),
      ).toBeInTheDocument();
    });

    it("a kind the tabs do not name reads every kind", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([service(1)]));
      show("?kind=oauth");
      await screen.findByRole("link", { name: "Service 1" });
      expect(servicesApi.list).toHaveBeenCalledWith("v1", null, null);
    });
  });

  it("a later page opened from a link offers the first page, and no row numbers", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(51)]));
    show("?cursor=c2");
    await screen.findByRole("link", { name: "Service 51" });
    expect(servicesApi.list).toHaveBeenCalledWith("v1", "c2", null);
    expect(
      screen.getByText("Showing a later page of services"),
    ).toBeInTheDocument();
    const pager = within(
      screen.getByRole("navigation", { name: "Pages of services" }),
    );
    expect(pager.getByRole("link", { name: "First page" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services",
    );
  });

  it("a page link the API no longer takes is a dead link, not a failure", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockRejectedValue(refusal(400));
    show("?cursor=stale");
    expect(await screen.findByText("Nothing on this page")).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Go to the first page" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services");
    expect(screen.queryByText(/Could not load/)).toBeNull();
    // A refusal is not asked for twice.
    expect(servicesApi.list).toHaveBeenCalledTimes(1);
  });
});

describe("a vault: Recently deleted", () => {
  const deleted = (n: number, over: Partial<Service> = {}) =>
    service(n, {
      deletedAt: "2026-11-20T10:00:00.000Z",
      purgeAt: "2026-12-20T10:00:00.000Z",
      ...over,
    });

  /** Opens Recently deleted from the vault's menu: a dialog over the
   *  vault, never a tab of it. */
  const openDeleted = async () => {
    await userEvent.click(
      await screen.findByRole("button", {
        name: "More actions for Engineering",
      }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Recently deleted" }),
    );
    return within(
      await screen.findByRole("dialog", { name: "Recently deleted" }),
    );
  };

  const deletedRow = (name: string) => {
    const cell = screen.getByText(name, { selector: "span" });
    const row = cell.closest("tr");
    if (!row) throw new Error(`no row for ${name}`);
    return within(row);
  };

  it("is a dialog from the menu: the vault's deleted services, with when each goes for good", async () => {
    vi.useFakeTimers({
      toFake: ["Date"],
      now: Date.parse("2026-11-27T12:00:00.000Z"),
    });
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(1)]));
    servicesApi.listDeleted.mockResolvedValue(
      page([deleted(1, { name: "Old Stripe key" })]),
    );
    show();
    await screen.findByRole("link", { name: "Service 1" });
    // Nothing is asked for until the dialog opens.
    expect(servicesApi.listDeleted).not.toHaveBeenCalled();
    const dialog = await openDeleted();
    expect(await dialog.findByText("Old Stripe key")).toBeInTheDocument();
    expect(servicesApi.listDeleted).toHaveBeenCalledWith("v1", null);
    // Not a page of its own: the URL stays as it was.
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.shallow.push).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("tab", { name: "Recently deleted" }),
    ).not.toBeInTheDocument();
    const row = deletedRow("Old Stripe key");
    // 27 Nov to 20 Dec: 23 days, on a clock held still. Said twice: once
    // for a wide page, once for a narrow one.
    expect(
      row
        .getAllByText(/^Deleted forever on/)
        .map((line) => line.textContent?.replace(/ on .+ \(/, " on a day (")),
    ).toEqual([
      "Deleted forever on a day (in 23 days)",
      "Deleted forever on a day (in 23 days)",
    ]);
    // A deleted service has no page: its name is not a link.
    expect(
      dialog.queryByRole("link", { name: "Old Stripe key" }),
    ).not.toBeInTheDocument();
    expect(
      row.getByRole("button", { name: "Restore Old Stripe key" }),
    ).toBeEnabled();
    expect(
      row.getByRole("button", { name: "Delete Old Stripe key forever" }),
    ).toBeEnabled();
  });

  it("says nothing is deleted, and for how long a service would stay", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    servicesApi.listDeleted.mockResolvedValue(page([]));
    show();
    const dialog = await openDeleted();
    expect(await dialog.findByText("Nothing deleted")).toBeInTheDocument();
    expect(
      dialog.getByText(/stays here for 30 days, and can be restored/),
    ).toBeInTheDocument();
  });

  it("Restore shows it is working, sends one restore, and the list is asked for again", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    servicesApi.listDeleted
      .mockResolvedValueOnce(page([deleted(1, { name: "Old key" })]))
      .mockResolvedValue(page([]));
    let finish: (value: Service) => void = () => undefined;
    servicesApi.restore.mockImplementation(
      () => new Promise<Service>((resolve) => (finish = resolve)),
    );
    show();
    const dialog = await openDeleted();
    await dialog.findByText("Old key");
    const button = deletedRow("Old key").getByRole("button", {
      name: "Restore Old key",
    });
    await userEvent.click(button);
    expect(button).toBeDisabled();
    expect(button).toHaveTextContent("Restoring…");
    // A second click while it runs sends nothing more.
    await userEvent.click(button);
    expect(servicesApi.restore).toHaveBeenCalledTimes(1);
    expect(servicesApi.restore.mock.calls[0]?.[0]).toBe("svc1");
    finish(service(1, { name: "Old key" }));
    expect(await dialog.findByText("Nothing deleted")).toBeInTheDocument();
  });

  it("a restore whose name is taken says so in the row, and the service stays", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    servicesApi.listDeleted.mockResolvedValue(
      page([deleted(1, { name: "dup" })]),
    );
    servicesApi.restore.mockRejectedValue(refusal(409));
    show();
    const dialog = await openDeleted();
    await dialog.findByText("dup");
    await userEvent.click(
      deletedRow("dup").getByRole("button", { name: "Restore dup" }),
    );
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "This vault already has a service with this name. Rename that service, then restore this one.",
    );
    expect(dialog.getByText("dup")).toBeInTheDocument();
  });

  it("Delete forever asks first, and Cancel sends nothing", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    servicesApi.listDeleted.mockResolvedValue(
      page([deleted(1, { name: "k" })]),
    );
    show();
    const dialog = await openDeleted();
    await dialog.findByText("k");
    const opener = deletedRow("k").getByRole("button", {
      name: "Delete k forever",
    });
    await userEvent.click(opener);
    const confirm = await screen.findByRole("alertdialog");
    expect(
      within(confirm).getByRole("heading", { name: "Delete k forever?" }),
    ).toBeInTheDocument();
    expect(confirm).toHaveTextContent("It cannot be restored.");
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Cancel" }),
    );
    expect(servicesApi.destroy).not.toHaveBeenCalled();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("Delete forever, confirmed, shows it is working and the service leaves the list", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    servicesApi.listDeleted
      .mockResolvedValueOnce(page([deleted(1, { name: "k" })]))
      .mockResolvedValue(page([]));
    let finish: () => void = () => undefined;
    servicesApi.destroy.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    show();
    const dialog = await openDeleted();
    await dialog.findByText("k");
    await userEvent.click(
      deletedRow("k").getByRole("button", { name: "Delete k forever" }),
    );
    const confirmDialog = await screen.findByRole("alertdialog");
    const confirm = within(confirmDialog).getByRole("button", {
      name: "Delete forever",
    });
    await userEvent.click(confirm);
    expect(confirm).toBeDisabled();
    expect(confirm).toHaveTextContent("Deleting forever…");
    expect(servicesApi.destroy).toHaveBeenCalledTimes(1);
    expect(servicesApi.destroy.mock.calls[0]?.[0]).toBe("svc1");
    finish();
    expect(await dialog.findByText("Nothing deleted")).toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("a refused Delete forever stays open and says why", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    servicesApi.listDeleted.mockResolvedValue(
      page([deleted(1, { name: "k" })]),
    );
    servicesApi.destroy.mockRejectedValue(refusal(409));
    show();
    const dialog = await openDeleted();
    await dialog.findByText("k");
    await userEvent.click(
      deletedRow("k").getByRole("button", { name: "Delete k forever" }),
    );
    const confirm = await screen.findByRole("alertdialog");
    await userEvent.click(
      within(confirm).getByRole("button", { name: "Delete forever" }),
    );
    expect(await within(confirm).findByRole("alert")).toHaveTextContent(
      "This service was restored, so it was not deleted forever.",
    );
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
  });

  it("shows more, adding the next page under the rows already there", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    servicesApi.listDeleted.mockImplementation(async (_vault, cursor) =>
      cursor === "next-1"
        ? page([deleted(2, { name: "Second" })])
        : page([deleted(1, { name: "First" })], "next-1"),
    );
    show();
    const dialog = await openDeleted();
    await dialog.findByText("First");
    await userEvent.click(dialog.getByRole("button", { name: "Show more" }));
    expect(await dialog.findByText("Second")).toBeInTheDocument();
    expect(dialog.getByText("First")).toBeInTheDocument();
    expect(servicesApi.listDeleted).toHaveBeenLastCalledWith("v1", "next-1");
    // The last page: nothing more to show.
    expect(dialog.queryByRole("button", { name: "Show more" })).toBeNull();
    // Paging stays inside the dialog: the vault's URL never moves.
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.shallow.push).not.toHaveBeenCalled();
  });
});

describe("a vault's services: a link that asks to add", () => {
  const LINEAR: App = {
    id: "linear",
    name: "Linear",
    description: "Issues and projects.",
    icon: "/icons/linear.svg",
    darkIcon: null,
    connection: "oauth",
    database: false,
    setup: "ready",
    available: true,
  };

  it("?add=<app> opens Add service on this vault with that app picked", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    appsApi.list.mockResolvedValue({ data: [LINEAR], nextCursor: null });
    show("?add=linear");
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add to a vault" }),
    );
    expect(
      await dialog.findByRole("button", { name: "Linear", pressed: true }),
    ).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Connect" })).toBeEnabled();
    expect(appsApi.list).toHaveBeenCalledWith("v1");
  });

  it("?add=<host> opens the API key form with the host filled in", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    appsApi.list.mockResolvedValue({ data: [LINEAR], nextCursor: null });
    show("?add=api.stripe.com");
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add to a vault" }),
    );
    expect(dialog.getByRole("tab", { name: "API key" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(dialog.getByLabelText("API host")).toHaveValue("api.stripe.com");
  });

  it("the link's ask is for the opening it caused: the next Add service starts empty", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(1)]));
    appsApi.list.mockResolvedValue({ data: [LINEAR], nextCursor: null });
    show("?add=api.stripe.com");
    const first = within(
      await screen.findByRole("dialog", { name: "Add to a vault" }),
    );
    await userEvent.click(first.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Add service" }));
    const second = within(
      await screen.findByRole("dialog", { name: "Add to a vault" }),
    );
    expect(second.getByRole("tab", { name: "Connected app" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  // Get started's link: Add service opens empty, and the mark leaves the
  // address, so a reload does not open it again.
  it("?new=1 opens Add service with nothing picked, and takes the mark off the address", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    appsApi.list.mockResolvedValue({ data: [LINEAR], nextCursor: null });
    show("?new=1&kind=app");
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add to a vault" }),
    );
    expect(
      await dialog.findByRole("button", { name: "Linear", pressed: false }),
    ).toBeInTheDocument();
    await waitFor(() => expect(nav.state.search).toBe("?kind=app"));
  });
});

describe("a vault's services: a GitHub organization that refused", () => {
  it("?add=github&org_access=<org> opens that organization's steps, not Add service", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show("?add=github&org_access=acme-inc");
    const dialog = within(
      await screen.findByRole("dialog", {
        name: "GitHub: acme-inc has not let OneCLI in",
      }),
    );
    expect(
      dialog.getByRole("link", { name: "Open authorized apps" }),
    ).toHaveAttribute("href", "https://github.com/settings/applications");
    expect(
      dialog.getByRole("link", { name: "Sign in to acme-inc" }),
    ).toHaveAttribute("href", "https://github.com/orgs/acme-inc/sso");
    expect(
      dialog.getByRole("button", { name: "Copy the message for an owner" }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("a value that is not an organization's login opens nothing of the kind", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    show("?add=github&org_access=a/b");
    await screen.findByRole("heading", { level: 1, name: "Services" });
    expect(
      screen.queryByRole("dialog", { name: /has not let OneCLI in/ }),
    ).toBeNull();
  });
});
