// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type {
  Service,
  ServiceDetails,
  ServiceListFilter,
  ServicePermissions,
  PermissionsWrite,
} from "@/lib/api/v2-services";
import {
  aService,
  aSummary,
  permissionsAt,
} from "@/lib/screens/services/service-fixtures";
import type { Vault } from "@/lib/api/v2-vaults";
import type { LlmKeyOrder } from "@/lib/api/v2-llm-key-order";
import { tabsLineOf } from "@/test/tabs-line";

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
  get: vi.fn<(id: string) => Promise<ServiceDetails>>(),
  list: vi.fn<
    (
      vaultId: string,
      options?: ServiceListFilter & { cursor?: string | null },
    ) => Promise<V2Page<Service>>
  >(),
  listDeleted:
    vi.fn<
      (vaultId: string, cursor?: string | null) => Promise<V2Page<Service>>
    >(),
  restore: vi.fn<(id: string) => Promise<Service>>(),
  destroy: vi.fn<(id: string) => Promise<void>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  renameService: vi.fn<(id: string, name: string) => Promise<Service>>(),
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

const popup = vi.hoisted(() => ({
  open: vi.fn<(app: string, scope: object) => Window | null>(),
}));
vi.mock("@/lib/connect-popup", () => ({ openConnectPopup: popup.open }));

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
// What an agent asked for on the vault: its own test file covers the card.
// Here the vault has none.
vi.mock("@/lib/api/v2-requested-services", () => ({
  list: vi.fn(async () => []),
}));

vi.mock("@/lib/api/v2-usage", () => ({
  vaultNames: vi.fn(async () => []),
}));

// The LLM keys tab's Claude key order: its own test file covers the line.
// Here a vault with none, unless a test answers otherwise.
const orderApi = vi.hoisted(() => ({
  getLlmKeyOrder: vi.fn<(vaultId: string) => Promise<LlmKeyOrder[]>>(
    async () => [],
  ),
}));
vi.mock("@/lib/api/v2-llm-key-order", () => orderApi);

// Which LLM keys rest: none, unless a test answers otherwise.
const restsApi = vi.hoisted(() => ({
  getLlmKeyRests: vi.fn(async (): Promise<unknown[]> => []),
  wakeLlmKey: vi.fn(),
}));
vi.mock("@/lib/api/v2-llm-key-rests", () => restsApi);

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
const { ServicesTable } = await import("./services-table");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { QUERY_STALE_MS } = await import("@/providers/query-provider");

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
    defaultOptions: {
      queries: {
        retry: false,
        retryDelay: 0,
        // As the app's client: a page under its screen reads fresh.
        staleTime: QUERY_STALE_MS,
      },
    },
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
  servicesApi.get.mockReset();
  servicesApi.list.mockReset();
  servicesApi.listDeleted.mockReset();
  servicesApi.restore.mockReset();
  servicesApi.destroy.mockReset();
  servicesApi.remove.mockReset();
  servicesApi.renameService.mockReset();
  servicesApi.permissions.mockReset();
  servicesApi.putPermissions.mockReset();
  appsApi.list.mockReset();
  popup.open.mockReset();
  orderApi.getLlmKeyOrder.mockReset();
  orderApi.getLlmKeyOrder.mockResolvedValue([]);
  restsApi.getLlmKeyRests.mockClear();
  restsApi.getLlmKeyRests.mockResolvedValue([]);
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
          permissionSummary: aSummary({
            service: "ask",
            allow: 12,
            ask: 3,
            never: 2,
            read: { allow: 10, ask: 0, never: 0 },
            write: { allow: 2, ask: 3, never: 2 },
          }),
        }),
        service(3, {
          name: "Claude",
          kind: "llm_key",
          app: "anthropic",
          permissionSummary: aSummary({ service: "never" }),
        }),
      ]),
    );
    show();
    expect(
      await screen.findByRole("link", { name: "Stripe test key" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services?open=svc1");
    expect(servicesApi.list).toHaveBeenCalledWith("v1", {
      kind: null,
      source: null,
      cursor: null,
    });
    // No "Last used" in the list. The last column is each row's menu.
    expect(
      screen.getAllByRole("columnheader").map((h) => h.textContent),
    ).toEqual(["Service", "Works on", "Permissions", "Actions"]);

    const key = rowFor("Stripe test key");
    expect(key.getByText("API key")).toBeInTheDocument();
    expect(key.getByText("api.stripe.com")).toBeInTheDocument();
    // Manage opens the service's panel on Permissions: a link, so a new
    // tab opens the same.
    const manage = key.getByRole("link", {
      name: "Manage permissions of Stripe test key",
    });
    expect(manage).toHaveTextContent("Manage");
    expect(manage).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?open=svc1&panel=permissions",
    );

    // Read and Write say what agents may do, as one link to the same place.
    // Its name ends with the marks said in words.
    const access = key.getByRole("link", {
      name: "Read, write permissions of Stripe test key: Agents can read and write.",
    });
    expect(access).toHaveTextContent("Read Write");
    expect(access).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?open=svc1&panel=permissions",
    );
    // An app's sides differ. The one that is not all at one level has the
    // bar, and the keyboard opens the marks in words as the pointer does.
    const words =
      "Read tools are allowed. Write tools: 2 allowed, 3 need approval, 2 blocked. Other requests need approval.";
    const waits = rowFor("GitHub").getByRole("link", {
      name: `Read, write permissions of GitHub: ${words}`,
    });
    expect(
      [...waits.querySelectorAll("[data-access]")].map((mark) => [
        mark.getAttribute("data-access"),
        mark.hasAttribute("data-mixed"),
      ]),
    ).toEqual([
      ["allow", false],
      ["allow", true],
    ]);
    act(() => waits.focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(words);
    // The name has them already: not said a second time.
    expect(waits).not.toHaveAttribute("aria-describedby");
    act(() => waits.blur());
    // Never on a key: nothing for agents, both words struck through.
    const off = rowFor("Claude").getByRole("link", {
      name: "Read, write permissions of Claude: Agents cannot use this service.",
    });
    expect(
      [...off.querySelectorAll("[data-access]")].map((mark) =>
        mark.getAttribute("data-access"),
      ),
    ).toEqual(["never", "never"]);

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

    const llm = rowFor("Claude");
    expect(llm.getByText("LLM key")).toBeInTheDocument();
    expect(llm.queryByText("Never")).toBeNull();
  });

  describe("a row's menu", () => {
    /** Opens the menu at the end of a service's row. */
    const openMenu = async (name: string) => {
      const button = rowFor(name).getByRole("button", {
        name: `More actions for ${name}`,
      });
      await userEvent.click(button);
      return { button, menu: within(await screen.findByRole("menu")) };
    };
    const keyAndApp = () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      servicesApi.list.mockResolvedValue(
        page([
          service(1, { name: "Stripe test key" }),
          service(2, { name: "GitHub", kind: "app", app: "github" }),
        ]),
      );
    };

    it("is the service's own, after Manage: Edit, Rename and Delete, for a key and for an app", async () => {
      keyAndApp();
      show();
      await screen.findByRole("link", { name: "Stripe test key" });
      // The menu ends the row, after Manage.
      const row = rowFor("Stripe test key");
      const manage = row.getByRole("link", {
        name: "Manage permissions of Stripe test key",
      });
      const more = row.getByRole("button", {
        name: "More actions for Stripe test key",
      });
      expect(row.getAllByRole("button")).toEqual([more]);
      expect(
        manage.compareDocumentPosition(more) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();

      const key = await openMenu("Stripe test key");
      expect(
        key.menu.getAllByRole("menuitem").map((item) => item.textContent),
      ).toEqual(["Edit", "Rename", "Delete"]);
      // Edit is a link that opens the service's panel over this list.
      expect(key.menu.getByRole("menuitem", { name: "Edit" })).toHaveAttribute(
        "href",
        "/o/o1/v/v1/services?open=svc1",
      );
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      // An app is signed in to again from its own panel, which Edit opens.
      const app = await openMenu("GitHub");
      expect(
        app.menu.getAllByRole("menuitem").map((item) => item.textContent),
      ).toEqual(["Edit", "Rename", "Delete"]);
    });

    it("renames from the row, and gives the keyboard back to the row's button", async () => {
      keyAndApp();
      servicesApi.renameService.mockResolvedValue(
        service(1, { name: "Stripe live key" }),
      );
      show();
      await screen.findByRole("link", { name: "Stripe test key" });
      const { button, menu } = await openMenu("Stripe test key");
      await userEvent.click(menu.getByRole("menuitem", { name: "Rename" }));
      const dialog = within(
        await screen.findByRole("dialog", { name: "Rename service" }),
      );
      const field = dialog.getByRole("textbox");
      expect(field).toHaveValue("Stripe test key");
      await userEvent.clear(field);
      await userEvent.type(field, "Stripe live key");
      await userEvent.click(dialog.getByRole("button", { name: "Save" }));
      await waitFor(() =>
        expect(servicesApi.renameService.mock.calls[0]).toEqual([
          "svc1",
          "Stripe live key",
        ]),
      );
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Rename service" }),
        ).toBeNull(),
      );
      await waitFor(() => expect(button).toHaveFocus());
    });

    it("deletes from the row, warning with the vault's name, and stays on the list", async () => {
      keyAndApp();
      servicesApi.remove.mockResolvedValue(undefined);
      show();
      await screen.findByRole("link", { name: "Stripe test key" });
      const { menu } = await openMenu("Stripe test key");
      await userEvent.click(menu.getByRole("menuitem", { name: "Delete" }));
      const dialog = within(await screen.findByRole("alertdialog"));
      // The vault has two live sessions: the warning is the page's own.
      expect(
        dialog.getByText(
          new RegExp(`Agent sessions on ${VAULT.name} that have it lose it`),
        ),
      ).toBeInTheDocument();
      // The list is asked for again, without the service.
      servicesApi.list.mockResolvedValue(
        page([service(2, { name: "GitHub", kind: "app", app: "github" })]),
      );
      await userEvent.click(
        dialog.getByRole("button", { name: "Delete service" }),
      );
      await waitFor(() =>
        expect(servicesApi.remove.mock.calls[0]?.[0]).toBe("svc1"),
      );
      await waitFor(() =>
        expect(
          screen.queryByRole("link", { name: "Stripe test key" }),
        ).toBeNull(),
      );
      expect(screen.getByRole("link", { name: "GitHub" })).toBeInTheDocument();
      expect(nav.router.replace).not.toHaveBeenCalled();
      expect(nav.router.push).not.toHaveBeenCalled();
    });
  });

  it("puts the LLM keys first under a label, then the apps and API keys, each by app and name", async () => {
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
      // A row's first link is its name. Read and Write and Manage follow.
      // A label's row has no link.
      .map(
        (row) =>
          within(row).queryAllByRole("link")[0]?.textContent ?? row.textContent,
      );
    // LLM keys by provider then name, apps by app, API keys by name.
    expect(names).toEqual([
      "LLM keys",
      "Claude 1",
      "claude 2",
      "Zed",
      "Other services",
      "GitHub",
      "Slack",
      "Alpha key",
      "zebra key",
    ]);
  });

  it("keeps a row's open rename when the labels come and go on a refresh", async () => {
    const client = new QueryClient();
    const table = (services: Service[]) => (
      <QueryClientProvider client={client}>
        <ServicesTable vaultId="v1" services={services} />
      </QueryClientProvider>
    );
    const key = service(1, { name: "Stripe test key" });
    const llmKey = service(2, { name: "Claude", kind: "llm_key" });
    const { rerender } = render(table([key]));
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for Stripe test key" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Rename" }),
    );
    const field = within(
      await screen.findByRole("dialog", { name: "Rename service" }),
    ).getByRole("textbox");
    await userEvent.clear(field);
    await userEvent.type(field, "Half a na");

    // Another person adds the vault's first LLM key, then deletes it.
    rerender(table([key, llmKey]));
    expect(screen.getByText("Other services")).toBeInTheDocument();
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue("Half a na");
    rerender(table([key]));
    expect(screen.queryByText("Other services")).toBeNull();
    expect(field).toBeInTheDocument();
    expect(field).toHaveValue("Half a na");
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

  it("on the LLM keys tab, keeps the rows' skeleton until the Claude key order is in, so the order never pushes the table down", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(
      page([
        service(1, { name: "Work plan", kind: "llm_key", app: "anthropic" }),
        service(2, { name: "Paid key", kind: "llm_key", app: "anthropic" }),
      ]),
    );
    let answer: (order: LlmKeyOrder[]) => void = () => {};
    orderApi.getLlmKeyOrder.mockReturnValue(
      new Promise<LlmKeyOrder[]>((resolve) => {
        answer = resolve;
      }),
    );
    show("?kind=llm_key");
    await waitFor(() => expect(servicesApi.list).toHaveBeenCalled());
    await waitFor(() => expect(orderApi.getLlmKeyOrder).toHaveBeenCalled());
    expect(screen.getByText("Loading services")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Work plan" })).toBeNull();
    answer([
      {
        provider: "anthropic",
        custom: false,
        services: [
          {
            id: "svc1",
            name: "Work plan",
            plan: "subscription",
            shared: false,
            enabled: true,
          },
          {
            id: "svc2",
            name: "Paid key",
            plan: "api_key",
            shared: false,
            enabled: true,
          },
        ],
      },
    ]);
    await screen.findByRole("link", { name: "Work plan" });
    expect(screen.getByText("Claude key order")).toBeInTheDocument();
  });

  it("on the LLM keys tab, a key order that cannot be read holds nothing back", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(
      page([
        service(1, { name: "Work plan", kind: "llm_key", app: "anthropic" }),
      ]),
    );
    orderApi.getLlmKeyOrder.mockRejectedValue(refusal(500));
    show("?kind=llm_key");
    await screen.findByRole("link", { name: "Work plan" });
    expect(screen.queryByText("Claude key order")).toBeNull();
  });

  describe("a service's panel, over the list", () => {
    const GITHUB = service(2, { name: "GitHub", kind: "app", app: "github" });
    const listed = () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      servicesApi.list.mockResolvedValue(page([GITHUB]));
      servicesApi.get.mockResolvedValue(GITHUB);
      servicesApi.permissions.mockResolvedValue(
        permissionsAt("ask", {
          tools: [{ tool: "create_issue", class: "write", level: "ask" }],
        }),
      );
    };

    it("Manage opens it on Permissions, in place, and the list stays under it", async () => {
      listed();
      show();
      await userEvent.click(
        await screen.findByRole("link", {
          name: "Manage permissions of GitHub",
        }),
      );
      // A move in place, and a new entry: Back closes the panel.
      expect(nav.shallow.push.mock.calls).toEqual([
        ["/o/o1/v/v1/services?open=svc2&panel=permissions"],
      ]);
      expect(nav.router.push).not.toHaveBeenCalled();
      const panel = within(
        await screen.findByRole("dialog", { name: "GitHub" }),
      );
      expect(panel.getByRole("tab", { name: "Permissions" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(
        await panel.findByText(
          "Applies to every agent session on Engineering, from its next request after you save.",
        ),
      ).toBeInTheDocument();
      expect(await panel.findByText("create_issue")).toBeInTheDocument();
      expect(servicesApi.get).toHaveBeenCalledWith("svc2");
      expect(servicesApi.permissions).toHaveBeenCalledWith("svc2");
      // The list was not read again for it.
      expect(servicesApi.list).toHaveBeenCalledTimes(1);
    });

    it("the name opens it on Details, and closing it leaves the list as it was", async () => {
      listed();
      show();
      await userEvent.click(
        await screen.findByRole("link", { name: "GitHub" }),
      );
      expect(nav.shallow.push.mock.calls).toEqual([
        ["/o/o1/v/v1/services?open=svc2"],
      ]);
      const panel = within(
        await screen.findByRole("dialog", { name: "GitHub" }),
      );
      expect(panel.getByRole("tab", { name: "Details" })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(servicesApi.permissions).not.toHaveBeenCalled();
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(nav.shallow.push.mock.calls.at(-1)).toEqual([
        "/o/o1/v/v1/services",
      ]);
      expect(servicesApi.list).toHaveBeenCalledTimes(1);
    });

    it("a link that names a service opens the list with its panel up", async () => {
      listed();
      show("?open=svc2");
      expect(
        await screen.findByRole("dialog", { name: "GitHub" }),
      ).toBeInTheDocument();
      expect(nav.shallow.push).not.toHaveBeenCalled();
    });

    it("its links keep the list's place: the kind and the page under the panel", async () => {
      listed();
      show("?kind=app&cursor=c2");
      expect(
        await screen.findByRole("link", { name: "GitHub" }),
      ).toHaveAttribute(
        "href",
        "/o/o1/v/v1/services?kind=app&cursor=c2&open=svc2",
      );
      expect(
        screen.getByRole("link", { name: "Manage permissions of GitHub" }),
      ).toHaveAttribute(
        "href",
        "/o/o1/v/v1/services?kind=app&cursor=c2&open=svc2&panel=permissions",
      );
      // Closing puts back the same list.
      await userEvent.click(screen.getByRole("link", { name: "GitHub" }));
      await screen.findByRole("dialog", { name: "GitHub" });
      await userEvent.keyboard("{Escape}");
      await waitFor(() =>
        expect(nav.shallow.push.mock.calls.at(-1)).toEqual([
          "/o/o1/v/v1/services?kind=app&cursor=c2",
        ]),
      );
    });

    it("no panel is drawn, and no service read, when the address names none", async () => {
      listed();
      show();
      await screen.findByRole("link", { name: "GitHub" });
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(servicesApi.get).not.toHaveBeenCalled();
    });

    // The openers are links, not the sheet's own trigger: the panel keeps
    // what the keyboard was on as it opens, and gives it back on close.
    it.each([
      ["the name", () => screen.getByRole("link", { name: "GitHub" })],
      [
        "Manage",
        () =>
          screen.getByRole("link", { name: "Manage permissions of GitHub" }),
      ],
    ])(
      "closed, gives the keyboard back to %s that opened it",
      async (_, opener) => {
        listed();
        show();
        await screen.findByRole("link", { name: "GitHub" });
        const link = opener();
        link.focus();
        await userEvent.keyboard("{Enter}");
        await screen.findByRole("dialog", { name: "GitHub" });
        expect(link).not.toHaveFocus();
        await userEvent.keyboard("{Escape}");
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expect(link).toHaveFocus();
      },
    );

    it("closed after the row menu's Edit, gives the keyboard back to the menu's button", async () => {
      listed();
      show();
      await screen.findByRole("link", { name: "GitHub" });
      const more = rowFor("GitHub").getByRole("button", {
        name: "More actions for GitHub",
      });
      more.focus();
      await userEvent.keyboard("{Enter}");
      const menu = within(await screen.findByRole("menu"));
      menu.getByRole("menuitem", { name: "Edit" }).focus();
      await userEvent.keyboard("{Enter}");
      await screen.findByRole("dialog", { name: "GitHub" });
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expect(more).toHaveFocus();
    });

    // The panel is not under the vault's gate: an old link to a key that
    // has moved since, from a vault the person can no longer read, still
    // follows the key.
    it("follows a moved key to its own vault, even when the address's vault is gone", async () => {
      vaultsApi.get.mockRejectedValue(refusal(404));
      servicesApi.get.mockResolvedValue({ ...GITHUB, vaultId: "v2" });
      show("?open=svc2");
      // Under the panel, the vault's own page says Not found.
      expect(
        await screen.findByRole("heading", { name: "Not found", hidden: true }),
      ).toBeInTheDocument();
      await waitFor(() =>
        expect(nav.router.replace.mock.calls).toEqual([
          ["/o/o1/v/v2/services?open=svc2"],
        ]),
      );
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

  it("gives only the app that needs signing in again its own Reconnect, which opens its sign-in at once", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(
      page([
        service(1, {
          name: "Slack",
          kind: "app",
          app: "slack",
          state: "reauth_required",
        }),
        service(2, { name: "Linear", kind: "app", state: "disconnected" }),
        service(3, { name: "Notion", kind: "app" }),
      ]),
    );
    appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    popup.open.mockReturnValue({ closed: false } as Window);
    show();
    await screen.findByRole("link", { name: "Slack" });
    for (const other of ["Linear", "Notion"])
      expect(
        rowFor(other).queryByRole("button", { name: `Reconnect ${other}` }),
      ).toBeNull();
    await userEvent.click(
      rowFor("Slack").getByRole("button", { name: "Reconnect Slack" }),
    );
    expect(popup.open.mock.calls).toEqual([
      ["slack", { connectionId: service(1).id, vaultId: service(1).vaultId }],
    ]);
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      /Finish in the window that opened/,
    );
  });

  it("reads no rests while no row is an LLM key", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(1, { name: "Plain" })]));
    show();
    await screen.findByRole("link", { name: "Plain" });
    expect(restsApi.getLlmKeyRests).not.toHaveBeenCalled();
  });

  it("marks a resting LLM key Resting until", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    servicesApi.list.mockResolvedValue(
      page([
        service(1, { name: "Work plan", kind: "llm_key", app: "anthropic" }),
        service(2, { name: "Paid key", kind: "llm_key", app: "anthropic" }),
      ]),
    );
    restsApi.getLlmKeyRests.mockResolvedValue([
      { serviceId: "svc1", provider: "anthropic", until, reason: null },
    ]);
    show();
    await screen.findByRole("link", { name: "Work plan" });
    expect(
      await rowFor("Work plan").findByText(/^Resting until /),
    ).toBeInTheDocument();
    expect(restsApi.getLlmKeyRests).toHaveBeenCalledWith("v1");
    expect(rowFor("Paid key").queryByText(/^Resting until /)).toBeNull();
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

    it("opens from the kinds' line, and gives the keyboard back to its button", async () => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([service(1)]));
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      show();
      const button = await screen.findByRole("button", { name: "Add service" });
      // Only the kinds' line offers it while the vault has services: the
      // button is at the end of that line, after the kinds.
      expect(
        screen.getAllByRole("button", { name: "Add service" }),
      ).toHaveLength(1);
      const kinds = screen.getByRole("navigation", {
        name: "Kinds of service",
      });
      expect(tabsLineOf(kinds)).toContainElement(button);
      expect(
        kinds.compareDocumentPosition(button) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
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
      // No kinds to narrow to, and the page's menu is still there.
      expect(
        screen.queryByRole("navigation", { name: "Kinds of service" }),
      ).toBeNull();
      expect(screen.getByRole("button", { name: /^More/ })).toBeVisible();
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
    "shows Not found for a %i, and draws none of its services",
    async (status) => {
      vaultsApi.get.mockRejectedValue(refusal(status));
      show();
      expect(
        await screen.findByRole("heading", { name: "Not found" }),
      ).toBeInTheDocument();
      expect(screen.queryByText("Vault not found.")).toBeNull();
      expect(screen.queryByText(/req-7/)).toBeNull();
      expect(vaultsApi.get).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole("table")).toBeNull();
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
    servicesApi.list.mockImplementation(async (_vault, options) =>
      options?.cursor === "c2"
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
    expect(servicesApi.list).toHaveBeenLastCalledWith("v1", {
      kind: null,
      source: null,
      cursor: "c2",
    });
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
      expect(servicesApi.list).toHaveBeenCalledWith("v1", {
        kind: "api_key",
        source: null,
        cursor: null,
      });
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
      ["app", "Connect an app", "All services"],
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
      ["", "All services"],
      ["?kind=app", "All services"],
      ["?kind=api_key", "API key"],
      ["?kind=llm_key", "LLM key"],
    ])("on %s the page's Add service opens on %s", async (query, dialogTab) => {
      vaultsApi.get.mockResolvedValue(VAULT);
      servicesApi.list.mockResolvedValue(page([service(1)]));
      appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
      show(query);
      await screen.findByRole("link", { name: "Service 1" });
      await userEvent.click(
        screen.getByRole("button", { name: "Add service" }),
      );
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByRole("tab", { name: dialogTab })).toHaveAttribute(
        "aria-selected",
        "true",
      );
    });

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
      ).toEqual(["Service", column, "Permissions", "Actions"]);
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
      expect(servicesApi.list).toHaveBeenCalledWith("v1", {
        kind: null,
        source: null,
        cursor: null,
      });
    });
  });

  it("a later page opened from a link offers the first page, and no row numbers", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([service(51)]));
    show("?cursor=c2");
    await screen.findByRole("link", { name: "Service 51" });
    expect(servicesApi.list).toHaveBeenCalledWith("v1", {
      kind: null,
      source: null,
      cursor: "c2",
    });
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
    // Never retried: asked once beside the vault, and once more when the
    // list mounts on the refusal (an errored read asks again on mount).
    expect(servicesApi.list).toHaveBeenCalledTimes(2);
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
    expect(second.getByRole("tab", { name: "All services" })).toHaveAttribute(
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

  // An agent's "add a key" link: the list's kind picks the dialog's tab.
  it("?kind=llm_key&new=1 opens Add service on the LLM key tab", async () => {
    vaultsApi.get.mockResolvedValue(VAULT);
    servicesApi.list.mockResolvedValue(page([]));
    appsApi.list.mockResolvedValue({ data: [LINEAR], nextCursor: null });
    show("?kind=llm_key&new=1");
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add to a vault" }),
    );
    expect(dialog.getByRole("tab", { name: "LLM key" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await waitFor(() => expect(nav.state.search).toBe("?kind=llm_key"));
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

describe("a vault's Services: first reads", () => {
  it("asks for the list's page beside the vault, once, before the vault answers", async () => {
    servicesApi.list.mockResolvedValue(page([service(1)]));
    let answer: (vault: Vault) => void = () => {};
    vaultsApi.get.mockReturnValue(
      new Promise<Vault>((resolve) => {
        answer = resolve;
      }),
    );
    show("?kind=api_key&cursor=c2");
    await waitFor(() => expect(servicesApi.list).toHaveBeenCalledTimes(1));
    answer(VAULT);
    await screen.findByRole("heading", { level: 1, name: "Services" });
    expect(servicesApi.list).toHaveBeenCalledTimes(1);
  });

  it("is still Not found for a refused vault, and tries its early read once", async () => {
    vaultsApi.get.mockRejectedValue(refusal(404));
    servicesApi.list.mockRejectedValue(refusal(404));
    show("?kind=api_key&cursor=c2");
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    await waitFor(() => expect(servicesApi.list).toHaveBeenCalledTimes(1));
    // A refusal is not asked again.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(servicesApi.list).toHaveBeenCalledTimes(1);
  });

  it("asks for the list's page at the address's place", async () => {
    vaultsApi.get.mockReturnValue(new Promise<Vault>(() => {}));
    servicesApi.list.mockResolvedValue(page([service(1)]));
    show("?kind=api_key&source=onepassword&cursor=c2");
    await waitFor(() =>
      expect(servicesApi.list.mock.calls).toEqual([
        ["v1", { kind: "api_key", source: "onepassword", cursor: "c2" }],
      ]),
    );
  });
});
