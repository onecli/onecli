// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2ApiError as V2ApiErrorType, V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type {
  Service,
  ServiceDetails,
  ServicePermissions,
  PermissionsWrite,
} from "@/lib/api/v2-services";
import type { Vault } from "@/lib/api/v2-vaults";
import type {
  AgentSessionListQuery,
  AgentSessionSummary,
} from "@/lib/api/v2-agent-sessions";
import { aSummary, permissionsAt } from "./service-fixtures";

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
  pick: vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const servicesApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<ServiceDetails>>(),
  permissions: vi.fn<(id: string) => Promise<ServicePermissions>>(),
  putPermissions:
    vi.fn<
      (id: string, write: PermissionsWrite) => Promise<ServicePermissions>
    >(),
  setPlainHttp:
    vi.fn<(id: string, allowPlainHttp: boolean) => Promise<Service>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
  renameService: vi.fn<(id: string, name: string) => Promise<Service>>(),
  replaceValue:
    vi.fn<
      (id: string, value: string, version: number) => Promise<ServiceDetails>
    >(),
}));
vi.mock("@/lib/api/v2-services", () => servicesApi);

const popup = vi.hoisted(() => ({
  open: vi.fn<
    (
      provider: string,
      options?: { connectionId?: string; vaultId?: string; method?: string },
    ) => Window | null
  >(),
}));
vi.mock("@/lib/connect-popup", () => ({ openConnectPopup: popup.open }));

const appsApi = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<App>>>(),
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: appsApi.list,
}));

const sessionsApi = vi.hoisted(() => ({
  list: vi.fn<
    (query: AgentSessionListQuery) => Promise<V2Page<AgentSessionSummary>>
  >(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  list: sessionsApi.list,
}));

const { ServicePanel } = await import("./service-panel");
const { aSessionSummary } =
  await import("@/lib/screens/sessions/session-fixtures");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

// The vault picker's list scrolls its active row into view. jsdom has no
// layout, and no such method.
beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined;
});

const vault = (id: string, name: string, sessionCount = 2): Vault =>
  aVault({
    id,
    name,
    slug: name.toLowerCase(),
    sessionCount,
    serviceCount: 3,
  });
const ENGINEERING = vault("v1", "Engineering");

const KEY: Service = {
  id: "svc1",
  vaultId: "v1",
  source: null,
  keyPermissions: null,
  kind: "api_key",
  name: "Stripe test key",
  app: null,
  hosts: ["api.stripe.com"],
  state: "ready",
  permissionSummary: aSummary(),
  allowPlainHttp: false,
  createdAt: "2026-11-02T10:00:00.000Z",
  rotatedAt: "2026-11-02T10:00:00.000Z",
  lastUsedAt: null,
  enabled: true,
  version: 0,
  deletedAt: null,
  purgeAt: null,
};
const APP: Service = {
  ...KEY,
  id: "svc2",
  kind: "app",
  name: "Stripe",
  app: "stripe",
  hosts: ["api.stripe.com", "files.stripe.com"],
};

const catalogued = (id: string, name: string, database = false): App => ({
  id,
  name,
  description: "An app.",
  icon: `/icons/${id}.svg`,
  darkIcon: null,
  connection: database ? "api_key" : "oauth",
  database,
  setup: "ready",
  available: true,
});
const CATALOGUE = [
  catalogued("stripe", "Stripe Payments"),
  catalogued("postgres", "PostgreSQL", true),
];

const KEY_PERMISSIONS: ServicePermissions = permissionsAt("allow");
const APP_PERMISSIONS = permissionsAt("ask", {
  tools: [
    { tool: "list_charges", class: "read", level: "allow" },
    { tool: "get_customer", class: "read", level: "allow" },
    { tool: "create_refund", class: "write", level: "ask" },
    { tool: "delete_customer", class: "write", level: "never" },
  ],
});

const API_SENTENCE = "A policy rule names this key. Remove it first.";
const refusal = (status: number, details: V2ApiErrorType["details"] = []) =>
  new V2ApiError({
    status,
    code: null,
    message: API_SENTENCE,
    details,
    requestId: "req-7",
  });

/** The vault's Services (`v1`), with one service's panel open over it, as
 *  the address names it. */
const show = (
  serviceId = "svc1",
  asked: { permissions?: boolean; reconnect?: boolean } = {},
  /** What the cache holds before the panel opens: a vault's list, say. */
  seed: (client: QueryClient) => void = () => undefined,
) => {
  nav.start(
    `?open=${serviceId}${asked.permissions ? "&panel=permissions" : ""}${asked.reconnect ? "&reconnect=1" : ""}`,
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  seed(client);
  return render(
    <QueryClientProvider client={client}>
      <ServicePanel orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
};

/** Engineering's list, read before the panel opened, with `rows` in it:
 *  the panel paints from its row. */
const listed =
  (...rows: Service[]) =>
  (client: QueryClient) =>
    client.setQueryData(queryKeysFor({}).v2.services.list("v1"), {
      data: rows,
      nextCursor: null,
    });

/** A key in Engineering. */
const aKey = () => {
  servicesApi.get.mockResolvedValue(KEY);
  servicesApi.permissions.mockResolvedValue(KEY_PERMISSIONS);
  sessionsApi.list.mockResolvedValue({ data: [], nextCursor: null });
  vaultsApi.get.mockResolvedValue(ENGINEERING);
};
const anApp = (permissions: ServicePermissions = APP_PERMISSIONS) => {
  servicesApi.get.mockResolvedValue(APP);
  servicesApi.permissions.mockResolvedValue(permissions);
  sessionsApi.list.mockResolvedValue({ data: [], nextCursor: null });
  vaultsApi.get.mockResolvedValue(ENGINEERING);
  appsApi.list.mockResolvedValue({ data: CATALOGUE, nextCursor: null });
};

/** Opens the panel's Permissions tab. Once, at most: a tab already open
 *  is used as it is. */
const openManage = async () => {
  const tab = await screen.findByRole("tab", { name: "Permissions" });
  if (tab.getAttribute("aria-selected") !== "true") await userEvent.click(tab);
};

/** The permissions section, on its tab, once its own read has answered.
 *  Opens the tab when it is not open yet. */
const section = async () => {
  await openManage();
  const region = await screen.findByRole("region", {
    name: "What agents may do",
  });
  await waitFor(() => expect(region).toHaveAttribute("aria-busy", "false"));
  return within(region);
};

/** Picks one of the header's "More" menu items. */
const fromMenu = async (service: string) => {
  await userEvent.click(await screen.findByRole("button", { name: "More" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: service }));
};

/** The three-way control of one tool, or of the service. */
const control = async (label: string) =>
  within((await section()).getByRole("group", { name: label }));

const chosen = async (label: string) =>
  (await control(label))
    .getAllByRole("radio")
    .filter((radio) => radio.getAttribute("aria-checked") === "true")
    .map((radio) => radio.getAttribute("aria-label"));

const firstCall = <A extends unknown[]>(fn: { mock: { calls: A[] } }) =>
  fn.mock.calls[0];

afterEach(() => {
  for (const fn of Object.values(vaultsApi)) fn.mockReset();
  for (const fn of Object.values(servicesApi)) fn.mockReset();
  appsApi.list.mockReset();
  sessionsApi.list.mockReset();
  nav.reset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  popup.open.mockReset();
});

describe("a service: reading", () => {
  it("shows a skeleton, then a key: its name, kind, where it is, and never a value", async () => {
    aKey();
    show();
    expect(screen.getByText("Loading the service")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { level: 2, name: "Stripe test key" }),
    ).toBeInTheDocument();
    expect(servicesApi.get).toHaveBeenCalledWith("svc1");
    expect(screen.getByText("API key")).toBeInTheDocument();
    expect(screen.getByText("Value", { selector: "dt" })).toBeInTheDocument();
    expect(screen.getByText("api.stripe.com")).toBeInTheDocument();

    // The vault is read by the id the service gave.
    await waitFor(() => expect(vaultsApi.get).toHaveBeenCalledWith("v1"));
    // A panel over the list, not a page: it is a dialog named by the
    // service, with no trail back to a list that is still on screen.
    expect(
      screen.getByRole("dialog", { name: "Stripe test key" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "breadcrumb" })).toBeNull();
    // It opens on Details. Permissions are on their own tab, and are not
    // read until it is opened.
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Details",
      "Permissions",
    ]);
    expect(screen.getByRole("tab", { name: "Details" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.queryByRole("region", { name: "What agents may do" }),
    ).toBeNull();
    expect(servicesApi.permissions).not.toHaveBeenCalled();
  });

  it("opens the permissions on their tab, with the tab in the address, and Escape closes the panel", async () => {
    aKey();
    show();
    await userEvent.click(
      await screen.findByRole("tab", { name: "Permissions" }),
    );
    expect(await chosen("What agents may do with Stripe test key")).toEqual([
      "Always allow",
    ]);
    // The note the sheet's header said is over the controls.
    expect(
      await screen.findByText(
        "Applies to every agent session on Engineering, from its next request after you save.",
      ),
    ).toBeInTheDocument();
    // The tab is the address's own, and no new history entry: Back still
    // closes the panel.
    expect(nav.shallow.replace.mock.calls.at(-1)).toEqual([
      "/o/o1/v/v1/services?open=svc1&panel=permissions",
    ]);
    expect(nav.shallow.push).not.toHaveBeenCalled();
    await userEvent.keyboard("{Escape}");
    // Closing is a new entry, so Back opens the panel again. The list
    // under it keeps its place.
    await waitFor(() =>
      expect(nav.shallow.push.mock.calls).toEqual([["/o/o1/v/v1/services"]]),
    );
    expect(nav.router.push).not.toHaveBeenCalled();
  });

  it("shows an app that signs in with Reconnect beside its app, its id, no secret row, and Reconnect in its menu", async () => {
    anApp();
    show("svc2");
    expect(
      await screen.findByRole("heading", { level: 2, name: "Stripe" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Connected app")).toBeInTheDocument();
    // A sign-in holds no secret a person gave: no row for one, and
    // Reconnect is beside the app.
    expect(screen.queryByText("Secret", { selector: "dt" })).toBeNull();
    const app = screen.getByText("App", { selector: "dt" })
      .nextElementSibling as HTMLElement;
    expect(
      await within(app).findByRole("button", { name: "Reconnect Stripe" }),
    ).toBeInTheDocument();
    expect(app).toHaveTextContent(/Reconnect$/);
    expect(screen.queryByRole("button", { name: /^Configure/ })).toBeNull();
    // Its id, to copy. The hosts are its app's, the same for everyone.
    const id = screen.getByText("ID", { selector: "dt" })
      .nextElementSibling as HTMLElement;
    expect(id).toHaveTextContent("svc2");
    expect(
      within(id).getByRole("button", { name: "Copy the ID" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Works on")).toBeNull();
    expect(screen.queryByText("files.stripe.com")).toBeNull();
    expect(screen.queryByText("Value", { selector: "dt" })).toBeNull();
    // The vault leads the id.
    expect(screen.getAllByRole("term").map((term) => term.textContent)).toEqual(
      ["App", "Vault", "Name", "ID", "Added", "Last used"],
    );
    expect(
      screen.getByText("Name", { selector: "dt" }).nextElementSibling,
    ).toHaveTextContent(/^Stripe$/);
    // Only an app is signed in to again.
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    const menu = within(await screen.findByRole("menu"));
    expect(
      menu.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Rename", "Reconnect", "Delete"]);
  });

  /** The value beside a term of the service's facts. */
  const fact = (term: string) => screen.getByText(term).nextElementSibling;
  /** The app's name on its row, apart from a Configure button beside it. */
  const appNamed = () => fact("App")?.firstElementChild;

  // A service carries the app's id. Its name comes from the apps list.
  it("names an app by its name in the apps list", async () => {
    anApp();
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    await waitFor(() =>
      expect(appNamed()).toHaveTextContent(/^Stripe Payments$/),
    );
    expect(appsApi.list).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Database")).toBeNull();
  });

  it("still shows an app, by its id, when the apps list cannot be read", async () => {
    anApp();
    appsApi.list.mockReset();
    appsApi.list.mockRejectedValue(refusal(403));
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    await waitFor(() => expect(appsApi.list).toHaveBeenCalled());
    expect(appNamed()).toHaveTextContent(/^stripe$/);
    expect(screen.queryByText(API_SENTENCE)).toBeNull();
    expect(screen.getByRole("button", { name: "More" })).toBeInTheDocument();
  });

  it("says in words that an app is a database", async () => {
    anApp();
    servicesApi.get.mockResolvedValue({
      ...APP,
      name: "Orders database",
      app: "postgres",
      hosts: ["db.internal"],
    });
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Orders database" });
    expect(await screen.findByText("Database")).toBeInTheDocument();
    expect(appNamed()).toHaveTextContent(/^PostgreSQL$/);
  });

  it("names an LLM key's provider, and asks for no apps list for a key", async () => {
    aKey();
    servicesApi.get.mockResolvedValue({
      ...KEY,
      kind: "llm_key",
      name: "Team model key",
      app: "anthropic",
      hosts: ["api.anthropic.com"],
    });
    show();
    await screen.findByRole("heading", { level: 2, name: "Team model key" });
    expect(fact("Provider")).toHaveTextContent(/^Anthropic$/);
    await section();
    expect(appsApi.list).not.toHaveBeenCalled();
  });

  it("an address that names another vault goes to the service's own", async () => {
    servicesApi.get.mockResolvedValue({ ...KEY, vaultId: "v2" });
    show();
    await waitFor(() =>
      expect(nav.router.replace.mock.calls).toEqual([
        ["/o/o1/v/v2/services?open=svc1"],
      ]),
    );
    // A real navigation: a move in place would change the address and
    // leave the other vault's list on screen under the panel.
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    expect(nav.shallow.push).not.toHaveBeenCalled();
    expect(nav.router.push).not.toHaveBeenCalled();
  });

  it("an address that names the service's vault stays", async () => {
    aKey();
    show();
    expect(
      await screen.findByRole("heading", { level: 2, name: KEY.name }),
    ).toBeInTheDocument();
    expect(nav.router.replace).not.toHaveBeenCalled();
    expect(nav.shallow.replace).not.toHaveBeenCalled();
  });

  // One picture for deleted, moved out of reach and not yours.
  it.each([404, 403])(
    "shows Not found for a %i, and asks for nothing else",
    async (status) => {
      servicesApi.get.mockRejectedValue(refusal(status));
      show();
      expect(
        await screen.findByRole("heading", { name: "Service not found" }),
      ).toBeInTheDocument();
      expect(screen.queryByText(API_SENTENCE)).toBeNull();
      expect(screen.queryByText(/req-7/)).toBeNull();
      expect(servicesApi.get).toHaveBeenCalledTimes(1);
      expect(servicesApi.permissions).not.toHaveBeenCalled();
      expect(vaultsApi.get).not.toHaveBeenCalled();
    },
  );

  it("shows a failure with its request id, and Try again reads the service again", async () => {
    servicesApi.get.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText("Could not load this service"),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    aKey();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("heading", { level: 2, name: "Stripe test key" }),
    ).toBeInTheDocument();
  });

  it("still shows the service when its vault cannot be read", async () => {
    aKey();
    vaultsApi.get.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByRole("heading", { level: 2, name: "Stripe test key" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open the vault" }),
    ).toHaveAttribute("href", "/o/o1/v/v1");
  });

  it("keeps the service on screen when only its permissions fail, and retries them in place", async () => {
    aKey();
    servicesApi.permissions.mockRejectedValue(refusal(503));
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    await openManage();
    expect(
      await screen.findByText("Could not load the permissions"),
    ).toBeInTheDocument();
    servicesApi.permissions.mockResolvedValue(KEY_PERMISSIONS);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await chosen("What agents may do with Stripe test key")).toEqual([
      "Always allow",
    ]);
  });
});

describe("a service: what agents may do with a key", () => {
  const KEY_CONTROL = "What agents may do with Stripe test key";

  it("has one control with words, no switch, and no Save until something changes", async () => {
    aKey();
    show();
    expect(await chosen(KEY_CONTROL)).toEqual(["Always allow"]);
    const ctl = await control(KEY_CONTROL);
    expect(ctl.getAllByRole("radio").map((radio) => radio.textContent)).toEqual(
      ["Always allow", "Needs approval", "Never"],
    );
    expect((await section()).queryByRole("switch")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("saves the level picked, shows what the API stored, and hides Save again", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Needs approval" }));
    expect(await chosen(KEY_CONTROL)).toEqual(["Needs approval"]);
    expect(screen.getByText("Not saved yet.")).toBeInTheDocument();
    // Nothing is sent until Save.
    expect(servicesApi.putPermissions).not.toHaveBeenCalled();

    servicesApi.putPermissions.mockResolvedValue(permissionsAt("ask"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled(),
    );
    expect(firstCall(servicesApi.putPermissions)).toEqual([
      "svc1",
      { service: "ask", tools: [] },
    ]);
    expect(servicesApi.putPermissions).toHaveBeenCalledTimes(1);
    expect(await chosen(KEY_CONTROL)).toEqual(["Needs approval"]);
    expect(toast.success).toHaveBeenCalledWith("Permissions saved");
  });

  it("Cancel puts back what was read and sends nothing", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(await chosen(KEY_CONTROL)).toEqual(["Always allow"]);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(servicesApi.putPermissions).not.toHaveBeenCalled();
  });

  it("picking back the level that was read is no change: Save goes away", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await userEvent.click(ctl.getByRole("radio", { name: "Always allow" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("a refused save keeps the choice and explains in our words, not the API's", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Needs approval" }));
    servicesApi.putPermissions.mockRejectedValue(
      refusal(403, [
        { field: "plan", issue: "plan_required", message: "a-plan" },
      ]),
    );
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      '"Needs approval" is not part of this organization\'s plan.',
    );
    expect(alert).not.toHaveTextContent("policy rule");
    expect(alert).not.toHaveTextContent("req-7");
    expect(await chosen(KEY_CONTROL)).toEqual(["Needs approval"]);
    expect(toast.success).not.toHaveBeenCalled();

    // A new choice clears the refusal, and Save works again.
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    expect(screen.queryByRole("alert")).toBeNull();
    servicesApi.putPermissions.mockResolvedValue(permissionsAt("never"));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(servicesApi.putPermissions).toHaveBeenLastCalledWith("svc1", {
        service: "never",
        tools: [],
      }),
    );
  });

  it("a save that fails for no known reason gives the request id", async () => {
    aKey();
    show();
    const ctl = await control(KEY_CONTROL);
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    servicesApi.putPermissions.mockRejectedValue(refusal(500));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not save. Your changes are still here. Try again.",
    );
    expect(alert).toHaveTextContent("req-7");
  });

  it("a key with nothing set shows none selected, and says so", async () => {
    aKey();
    servicesApi.permissions.mockResolvedValue(permissionsAt(null));
    show();
    expect(await chosen(KEY_CONTROL)).toEqual([]);
    expect(
      (await section()).getByText(
        /Not set yet\. Agent sessions get nothing from this key/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });
});

describe("a service: what agents may do with an app", () => {
  it("lists the tools in two groups with their levels, and a row for other requests", async () => {
    anApp();
    show("svc2");
    const s = await section();
    expect(
      s.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual(["Read-only", "Write / delete", "Not listed above"]);
    expect(await chosen("list_charges")).toEqual(["Always allow"]);
    expect(await chosen("create_refund")).toEqual(["Needs approval"]);
    expect(await chosen("delete_customer")).toEqual(["Never"]);
    expect(await chosen("Other requests")).toEqual(["Needs approval"]);
    // The sheet has no on/off switch: every tool is set by its row.
    expect(s.queryByRole("switch")).toBeNull();
    // A group's button says what its tools share, or that they differ.
    expect(
      s.getByRole("button", { name: "Read-only: Always allow. Set all" }),
    ).toBeInTheDocument();
    expect(
      s.getByRole("button", { name: "Write / delete: Mixed. Set all" }),
    ).toBeInTheDocument();
    // No search field in the sheet.
    expect(s.queryByRole("searchbox")).toBeNull();
  });

  it("saves one changed tool as the service's level plus every tool that differs from it", async () => {
    anApp();
    show("svc2");
    const refund = await control("create_refund");
    await userEvent.click(refund.getByRole("radio", { name: "Never" }));
    servicesApi.putPermissions.mockImplementation(async (_id, write) => ({
      ...permissionsAt(write.service),
      tools: APP_PERMISSIONS.tools.map((tool) => ({
        ...tool,
        level:
          write.tools.find((t) => t.tool === tool.tool)?.level ?? write.service,
      })),
    }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled(),
    );
    expect(firstCall(servicesApi.putPermissions)).toEqual([
      "svc2",
      {
        service: "ask",
        tools: [
          { tool: "list_charges", level: "allow" },
          { tool: "get_customer", level: "allow" },
          { tool: "create_refund", level: "never" },
          { tool: "delete_customer", level: "never" },
        ],
      },
    ]);
    expect(await chosen("create_refund")).toEqual(["Never"]);
  });

  it("a group's menu sets every tool in it at once", async () => {
    anApp();
    show("svc2");
    const s = await section();
    await userEvent.click(
      s.getByRole("button", { name: "Write / delete: Mixed. Set all" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", {
        name: "Set all to Needs approval",
      }),
    );
    expect(await chosen("create_refund")).toEqual(["Needs approval"]);
    expect(await chosen("delete_customer")).toEqual(["Needs approval"]);
    // The other group is untouched.
    expect(await chosen("list_charges")).toEqual(["Always allow"]);
    expect(
      s.getByRole("button", {
        name: "Write / delete: Needs approval. Set all",
      }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("the row for other requests changes the service's own level", async () => {
    anApp();
    show("svc2");
    const other = await control("Other requests");
    await userEvent.click(other.getByRole("radio", { name: "Never" }));
    servicesApi.putPermissions.mockResolvedValue(APP_PERMISSIONS);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(servicesApi.putPermissions).toHaveBeenCalled());
    expect(firstCall(servicesApi.putPermissions)?.[1]).toEqual({
      service: "never",
      tools: [
        { tool: "list_charges", level: "allow" },
        { tool: "get_customer", level: "allow" },
        { tool: "create_refund", level: "ask" },
      ],
    });
  });

  it("an app whose two levels can differ has a row for other reads and one for other writes", async () => {
    anApp({
      ...APP_PERMISSIONS,
      service: "ask",
      otherReads: "ask",
      otherWrites: "allow",
      otherSplit: true,
    });
    show("svc2");
    const s = await section();
    expect(
      s.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual(["Read-only", "Write / delete", "Not listed above"]);
    expect(await chosen("Other reads")).toEqual(["Needs approval"]);
    expect(await chosen("Other writes")).toEqual(["Always allow"]);
    expect(s.queryByRole("group", { name: "Other requests" })).toBeNull();
    expect(
      s.getByText("A GET or HEAD request that is none of the tools above."),
    ).toBeInTheDocument();
    expect(
      s.getByText(
        "Any other request that is none of the tools above: create, update, delete.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("other reads is saved by itself: other writes and every tool stay", async () => {
    const split: ServicePermissions = {
      ...APP_PERMISSIONS,
      service: "allow",
      otherReads: "allow",
      otherWrites: "allow",
      otherSplit: true,
    };
    anApp(split);
    show("svc2");
    const reads = await control("Other reads");
    await userEvent.click(reads.getByRole("radio", { name: "Needs approval" }));
    expect(await chosen("Other writes")).toEqual(["Always allow"]);
    expect(await chosen("list_charges")).toEqual(["Always allow"]);
    servicesApi.putPermissions.mockResolvedValue(split);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(servicesApi.putPermissions).toHaveBeenCalled());
    // The service's level is the stricter of the two. The looser is sent
    // beside it, and each tool that differs keeps its own.
    expect(firstCall(servicesApi.putPermissions)?.[1]).toEqual({
      service: "ask",
      otherWrites: "allow",
      tools: [
        { tool: "list_charges", level: "allow" },
        { tool: "get_customer", level: "allow" },
        { tool: "delete_customer", level: "never" },
      ],
    });
  });

  it("an app that takes one level keeps the one row, whatever is stored", async () => {
    anApp({
      ...APP_PERMISSIONS,
      service: "ask",
      otherReads: "allow",
      otherWrites: "ask",
      otherSplit: false,
    });
    show("svc2");
    expect(await chosen("Other requests")).toEqual(["Needs approval"]);
    const s = await section();
    expect(s.queryByRole("group", { name: "Other reads" })).toBeNull();
    expect(s.queryByRole("group", { name: "Other writes" })).toBeNull();
  });

  it("a tool with nothing set shows none selected and says Not set", async () => {
    anApp(
      permissionsAt(null, {
        tools: [
          { tool: "list_charges", class: "read", level: null },
          { tool: "create_refund", class: "write", level: "ask" },
        ],
      }),
    );
    show("svc2");
    expect(await chosen("list_charges")).toEqual([]);
    expect(await chosen("create_refund")).toEqual(["Needs approval"]);
    expect(await chosen("Other requests")).toEqual([]);
    expect((await section()).getAllByText("Not set")).toHaveLength(2);
    // Nothing set is not a change: no Save.
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("an app with no listed tools has one row for every request", async () => {
    anApp(permissionsAt("ask"));
    show("svc2");
    const s = await section();
    expect(
      s.getAllByRole("heading", { level: 3 }).map((h) => h.textContent),
    ).toEqual(["Requests"]);
    expect(await chosen("Every request")).toEqual(["Needs approval"]);
  });
});

describe("a service: turning an app back on from Never", () => {
  /** The app with every level at Never, as the API reads it back. */
  const OFF = permissionsAt("never", {
    tools: APP_PERMISSIONS.tools.map((tool) => ({ ...tool, level: "never" })),
  });
  const NOTE = /^Never: no agent session gets this service's credential/;

  const pick = async (label: string, level: string) =>
    userEvent.click((await control(label)).getByRole("radio", { name: level }));
  const setAll = async (group: string, level: string) => {
    await userEvent.click(
      (await section()).getByRole("button", {
        name: new RegExp(`^${group}: .*Set all$`),
      }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: `Set all to ${level}` }),
    );
  };

  it.each<{
    way: string;
    split?: boolean;
    act: () => Promise<void>;
    write: PermissionsWrite;
  }>([
    {
      way: "one tool",
      act: () => pick("list_charges", "Always allow"),
      write: {
        service: "never",
        tools: [{ tool: "list_charges", level: "allow" }],
      },
    },
    {
      way: "a group's menu",
      act: () => setAll("Read-only", "Always allow"),
      write: {
        service: "never",
        tools: [
          { tool: "list_charges", level: "allow" },
          { tool: "get_customer", level: "allow" },
        ],
      },
    },
    {
      way: "the row for other requests",
      act: () => pick("Other requests", "Needs approval"),
      write: {
        service: "ask",
        tools: OFF.tools.map(({ tool }) => ({ tool, level: "never" })),
      },
    },
    {
      way: "the row for other reads alone",
      split: true,
      act: () => pick("Other reads", "Always allow"),
      write: { service: "never", otherReads: "allow", tools: [] },
    },
    {
      way: "the row for other writes alone",
      split: true,
      act: () => pick("Other writes", "Needs approval"),
      write: { service: "never", otherWrites: "ask", tools: [] },
    },
  ])("$way can be set, and is what is saved", async (sample) => {
    const { split = false, act, write } = sample;
    anApp({ ...OFF, otherSplit: split });
    servicesApi.putPermissions.mockResolvedValue(APP_PERMISSIONS);
    show("svc2");
    await act();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(servicesApi.putPermissions).toHaveBeenCalledWith("svc2", write),
    );
  });

  it("picking Never for the last level locks nothing: any of them can be put back before the save", async () => {
    anApp();
    show("svc2");
    await setAll("Read-only", "Never");
    await setAll("Write / delete", "Never");
    await pick("Other requests", "Never");
    const s = await section();
    for (const radio of s.getAllByRole("radio")) expect(radio).toBeEnabled();
    await pick("create_refund", "Needs approval");
    expect(await chosen("create_refund")).toEqual(["Needs approval"]);
  });

  it("no pick changes the words around the rows: the note follows what is saved", async () => {
    anApp(OFF);
    servicesApi.putPermissions.mockResolvedValueOnce(APP_PERMISSIONS);
    show("svc2");
    const s = await section();
    const OTHER = "A request that is none of the tools above.";
    expect(s.getByText(NOTE)).toBeInTheDocument();
    expect(s.getByText(OTHER)).toBeInTheDocument();
    await pick("list_charges", "Always allow");
    await pick("Other requests", "Always allow");
    expect(s.getByText(NOTE)).toBeInTheDocument();
    expect(s.getByText(OTHER)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(s.queryByText(NOTE)).toBeNull());

    // And the other way: Never everywhere says so only once it is saved.
    await setAll("Read-only", "Never");
    await setAll("Write / delete", "Never");
    await pick("Other requests", "Never");
    expect(s.queryByText(NOTE)).toBeNull();
    servicesApi.putPermissions.mockResolvedValueOnce(OFF);
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await s.findByText(NOTE)).toBeInTheDocument();
  });

  it("the rows wait while a save is on its way, and a refused one keeps the choice", async () => {
    anApp(OFF);
    let refuse: (error: Error) => void = () => undefined;
    servicesApi.putPermissions.mockReturnValue(
      new Promise((_, reject) => {
        refuse = reject;
      }),
    );
    show("svc2");
    await pick("list_charges", "Always allow");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    const s = await section();
    await waitFor(() => {
      for (const radio of s.getAllByRole("radio")) expect(radio).toBeDisabled();
    });
    refuse(refusal(500));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    for (const radio of s.getAllByRole("radio")) expect(radio).toBeEnabled();
    expect(await chosen("list_charges")).toEqual(["Always allow"]);
  });

  it("an app with no listed tools is turned back on by its one row", async () => {
    anApp(permissionsAt("never"));
    servicesApi.putPermissions.mockResolvedValue(permissionsAt("allow"));
    show("svc2");
    await pick("Every request", "Always allow");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(servicesApi.putPermissions).toHaveBeenCalledWith("svc2", {
        service: "allow",
        tools: [],
      }),
    );
  });
});

describe("a service: the More menu", () => {
  it("gives the keyboard back to the menu's button when a dialog closes", async () => {
    aKey();
    show();
    for (const service of ["Rename", "Delete"]) {
      await fromMenu(service);
      const dialog = await screen.findByRole(
        service === "Rename" ? "dialog" : "alertdialog",
      );
      await userEvent.keyboard("{Escape}");
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      await waitFor(() =>
        expect(screen.getByRole("button", { name: "More" })).toHaveFocus(),
      );
    }
  });

  // A change that was not saved is not kept for the next opening.
  it("a permission change not saved is dropped when its tab is left", async () => {
    aKey();
    show();
    const ctl = await control("What agents may do with Stripe test key");
    await userEvent.click(ctl.getByRole("radio", { name: "Never" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    await userEvent.click(screen.getByRole("tab", { name: "Details" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "What agents may do" }),
      ).toBeNull(),
    );
    expect(await chosen("What agents may do with Stripe test key")).toEqual([
      "Always allow",
    ]);
    expect(screen.queryByRole("button", { name: "Save" })).toBeDisabled();
    expect(servicesApi.putPermissions).not.toHaveBeenCalled();
  });
});

describe("a service: rename", () => {
  const openRename = async () => {
    await fromMenu("Rename");
    return within(
      await screen.findByRole("dialog", { name: "Rename service" }),
    );
  };

  it("starts with the name, sends the new one once, and shows it", async () => {
    aKey();
    show();
    const dialog = await openRename();
    const field = dialog.getByRole("textbox", { name: "Name" });
    expect(field).toHaveValue("Stripe test key");
    // The same name is no change.
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.clear(field);
    await userEvent.type(field, "  Stripe live key  ");
    servicesApi.renameService.mockResolvedValue({
      ...KEY,
      name: "Stripe live key",
    });
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Rename service" }),
      ).toBeNull(),
    );
    expect(servicesApi.renameService).toHaveBeenCalledTimes(1);
    expect(firstCall(servicesApi.renameService)).toEqual([
      "svc1",
      "Stripe live key",
    ]);
    expect(
      await screen.findByRole("heading", { level: 2, name: "Stripe live key" }),
    ).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Service renamed");
    // The page keeps what the read gave beside the new name.
    expect(servicesApi.get).toHaveBeenCalledTimes(1);
  });

  it("explains a taken name in our words and keeps the dialog", async () => {
    aKey();
    show();
    const dialog = await openRename();
    const field = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.clear(field);
    await userEvent.type(field, "GitHub");
    servicesApi.renameService.mockRejectedValue(refusal(409));
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "This vault already has a service with this name. Pick another.",
    );
    expect(
      screen.getByRole("dialog", { name: "Rename service" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "Stripe test key",
        hidden: true,
      }),
    ).toBeInTheDocument();
  });

  it("an empty name is refused before anything is sent", async () => {
    aKey();
    show();
    const dialog = await openRename();
    const field = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.clear(field);
    await userEvent.type(field, "   ");
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await userEvent.keyboard("{Enter}");
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(servicesApi.renameService).not.toHaveBeenCalled();
  });
});

describe("a service: reconnect an app", () => {
  const aWindow = () =>
    ({ closed: false, focus: vi.fn() }) as unknown as Window;

  it("opens the connect window for the same connection and vault, and closes when it is signed in", async () => {
    anApp();
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    popup.open.mockReturnValue(aWindow());
    await fromMenu("Reconnect");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(popup.open).toHaveBeenCalledTimes(1);
    expect(firstCall(popup.open)).toEqual([
      "stripe",
      { connectionId: "svc2", vaultId: "v1" },
    ]);
    expect(
      dialog.getByRole("heading", { name: "Reconnect “Stripe”" }),
    ).toBeInTheDocument();
    expect(dialog.getByRole("status")).toHaveTextContent(
      /Finish in the window that opened/,
    );
    // Not closed while the window is open.
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "app-connected", provider: "stripe" },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Stripe Payments reconnected");
    await waitFor(() => expect(servicesApi.get).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "More" })).toHaveFocus(),
    );
  });

  // A row's menu reconnects too: the row reads the vault's list, so the
  // list is read again and drops its "Sign in again".
  it("a reconnect makes the vault's list read again, not only the service", async () => {
    anApp();
    let client: QueryClient | undefined;
    show("svc2", {}, (given) => {
      client = given;
      listed({ ...APP, state: "reauth_required" })(given);
    });
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    popup.open.mockReturnValue(aWindow());
    await fromMenu("Reconnect");
    await screen.findByRole("alertdialog");
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "app-connected", provider: "stripe" },
      }),
    );
    await waitFor(() =>
      expect(
        client?.getQueryState(queryKeysFor({}).v2.services.list("v1"))
          ?.isInvalidated,
      ).toBe(true),
    );
  });

  it("Reconnect beside the app opens its connect window in its press, and waits on it as the menu's does", async () => {
    anApp();
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    popup.open.mockReturnValue(aWindow());
    const configure = await screen.findByRole("button", {
      name: "Reconnect Stripe",
    });
    await userEvent.click(configure);
    expect(popup.open.mock.calls).toEqual([
      ["stripe", { connectionId: "svc2", vaultId: "v1" }],
    ]);
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByRole("heading", { name: "Reconnect “Stripe”" }),
    ).toBeInTheDocument();
    // Stripe Payments signs in.
    expect(
      dialog.getByText(/Sign in to Stripe Payments again\./),
    ).toBeVisible();
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "app-connected", provider: "stripe" },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Stripe Payments reconnected");
    await waitFor(() => expect(configure).toHaveFocus());
  });

  it("an app that records which key it holds shows that key's id, masked, in place of its own", async () => {
    anApp();
    servicesApi.get.mockResolvedValue({ ...APP, keyId: "AKIA...MPLE" });
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    const keyId = screen.getByText("Key ID", { selector: "dt" })
      .nextElementSibling as HTMLElement;
    // Its hidden middle is drawn as dots, as a hidden value is.
    expect(keyId).toHaveTextContent(/^AKIA••••MPLE$/);
    // A masked id is not one to copy, and the service's own is not shown.
    expect(within(keyId).queryByRole("button")).toBeNull();
    expect(screen.queryByText("ID", { selector: "dt" })).toBeNull();
    expect(screen.queryByText("svc2")).toBeNull();
    // Its name is above it.
    expect(screen.getAllByRole("term").map((term) => term.textContent)).toEqual(
      ["App", "Vault", "Name", "Key ID", "Added", "Last used"],
    );
  });

  it("says whose key an app holds, above its name, when its connection records it", async () => {
    anApp();
    servicesApi.get.mockResolvedValue({
      ...APP,
      name: "Deploy bot",
      keyId: "AKIA...MPLE",
      keyAccount: "123456789012",
      keyUser: "dana",
    });
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Deploy bot" });
    const beside = (term: string) =>
      screen.getByText(term, { selector: "dt" }).nextElementSibling;
    expect(beside("Account")).toHaveTextContent(/^123456789012$/);
    expect(beside("User")).toHaveTextContent(/^dana$/);
    expect(beside("Name")).toHaveTextContent(/^Deploy bot$/);
    expect(screen.getAllByRole("term").map((term) => term.textContent)).toEqual(
      [
        "App",
        "Vault",
        "Account",
        "User",
        "Name",
        "Key ID",
        "Added",
        "Last used",
      ],
    );
  });

  it("holds an AWS key's lines from its row in the list, so none moves when its own read lands", async () => {
    anApp();
    const row = { ...APP, app: "aws", name: "Deploy bot" };
    appsApi.list.mockResolvedValue({
      data: [{ ...catalogued("aws", "AWS"), connection: "credentials_import" }],
      nextCursor: null,
    });
    let land: (service: ServiceDetails) => void = () => undefined;
    servicesApi.get.mockReturnValue(
      new Promise((resolve) => {
        land = resolve;
      }),
    );
    show("svc2", {}, listed(row));
    await screen.findByText("Secret", { selector: "dt" });
    const terms = () =>
      screen.getAllByRole("term").map((term) => term.textContent);
    const held = [
      "App",
      "Vault",
      "Account",
      "User",
      "Name",
      "Key ID",
      "Secret",
      "Added",
      "Last used",
    ];
    expect(terms()).toEqual(held);
    land({
      ...row,
      sentAs: null,
      addedBy: null,
      keyId: "AKIA...MPLE",
      keyAccount: "123456789012",
      keyUser: "dana",
      connectedWith: "credentials_import",
    });
    expect(await screen.findByText("123456789012")).toBeInTheDocument();
    expect(terms()).toEqual(held);
  });

  it("offers no Configure or Reconnect from the list's row for an app that signs in, until its own read says how it connected", async () => {
    // The list's row does not say that this one was made with a key.
    anApp();
    let land: (service: ServiceDetails) => void = () => undefined;
    servicesApi.get.mockReturnValue(
      new Promise((resolve) => {
        land = resolve;
      }),
    );
    show("svc2", { reconnect: true }, listed(APP));
    await screen.findByText("Stripe Payments");
    expect(
      screen.queryByRole("button", { name: /^(Configure|Reconnect) / }),
    ).toBeNull();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    expect(
      await screen.findByRole("menuitem", { name: "Reconnect" }),
    ).toHaveAttribute("aria-disabled", "true");
    await userEvent.keyboard("{Escape}");
    land({ ...APP, connectedWith: "api_key" });
    // Then the dialog the link asked for is up, with the key's words.
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(/Enter the Stripe Payments credentials again\./),
    ).toBeVisible();
    // A key is configured, not signed in to again: the dialog says so.
    expect(
      dialog.getByRole("heading", { name: "Configure “Stripe”" }),
    ).toBeInTheDocument();
    popup.open.mockReturnValue(aWindow());
    await userEvent.click(dialog.getByRole("button", { name: "Configure" }));
    expect(popup.open.mock.calls).toEqual([
      ["stripe", { connectionId: "svc2", vaultId: "v1", method: "api_key" }],
    ]);
  });

  it("holds Configure's place until the catalogue says how the app connects", async () => {
    anApp();
    let land: (page: Awaited<ReturnType<typeof appsApi.list>>) => void = () =>
      undefined;
    appsApi.list.mockReturnValue(
      new Promise((resolve) => {
        land = resolve;
      }),
    );
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    // Nor is its id shown where its name will be.
    expect(
      screen.getByText("App", { selector: "dt" }).nextElementSibling,
    ).toHaveTextContent(/^$/);
    expect(
      screen.queryByRole("button", { name: /^(Configure|Reconnect) / }),
    ).toBeNull();
    expect(screen.queryByText("Secret", { selector: "dt" })).toBeNull();
    land({
      data: [
        { ...catalogued("stripe", "Stripe Payments"), connection: "api_key" },
      ],
      nextCursor: null,
    });
    const configure = await screen.findByRole("button", {
      name: "Configure Stripe",
    });
    expect(configure.closest("dd")?.previousElementSibling).toHaveTextContent(
      /^Secret$/,
    );
  });

  it("an app given its keys in a form is asked for them again, not to sign in", async () => {
    anApp();
    appsApi.list.mockResolvedValue({
      data: [
        { ...catalogued("stripe", "Stripe Payments"), connection: "api_key" },
      ],
      nextCursor: null,
    });
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    await waitFor(() =>
      expect(
        screen.getByText("App", { selector: "dt" }).nextElementSibling,
      ).toHaveTextContent("Stripe Payments"),
    );
    // It was given a secret: a row of dots under its id, with Configure.
    const secret = await waitFor(
      () =>
        screen.getByText("Secret", { selector: "dt" })
          .nextElementSibling as HTMLElement,
    );
    expect(secret).toHaveTextContent(/^•+HiddenConfigure$/);
    expect(screen.getAllByRole("term").map((term) => term.textContent)).toEqual(
      ["App", "Vault", "Name", "ID", "Secret", "Added", "Last used"],
    );
    expect(
      screen.getByText("App", { selector: "dt" }).nextElementSibling,
    ).toHaveTextContent(/^Stripe Payments$/);
    popup.open.mockReturnValue(aWindow());
    await userEvent.click(
      within(secret).getByRole("button", { name: "Configure Stripe" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(/Enter the Stripe Payments credentials again\./),
    ).toBeVisible();
    expect(dialog.queryByText(/Sign in/)).toBeNull();
    expect(dialog.getByRole("status")).toHaveTextContent(
      /closes when the Stripe Payments credentials are saved/,
    );
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: window.location.origin,
        data: { type: "app-connected", provider: "stripe" },
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith(
      "Stripe Payments credentials saved",
    );
    // Its menu says Configure too, and never Reconnect.
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    const menu = within(await screen.findByRole("menu"));
    expect(
      menu.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Rename", "Configure", "Delete"]);
    await userEvent.click(menu.getByRole("menuitem", { name: "Configure" }));
    expect(
      within(await screen.findByRole("alertdialog")).getByRole("heading", {
        name: "Configure “Stripe”",
      }),
    ).toBeInTheDocument();
  });

  it("an app that also signs in, connected with a pasted key, is asked for the key again", async () => {
    // Stripe Payments signs in, by the catalogue. This connection says it
    // was made in the key form, and that is what decides.
    anApp();
    servicesApi.get.mockResolvedValue({ ...APP, connectedWith: "api_key" });
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    const secret = await waitFor(
      () =>
        screen.getByText("Secret", { selector: "dt" })
          .nextElementSibling as HTMLElement,
    );
    expect(secret).toHaveTextContent(/^•+HiddenConfigure$/);
    // Configure is beside the secret, not beside the app.
    expect(
      screen.getByText("App", { selector: "dt" }).nextElementSibling,
    ).toHaveTextContent(/^Stripe Payments$/);
    popup.open.mockReturnValue(aWindow());
    await userEvent.click(
      within(secret).getByRole("button", { name: "Configure Stripe" }),
    );
    // The window opens on the key form, not the sign-in.
    expect(popup.open.mock.calls).toEqual([
      ["stripe", { connectionId: "svc2", vaultId: "v1", method: "api_key" }],
    ]);
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(/Enter the Stripe Payments credentials again\./),
    ).toBeVisible();
    expect(dialog.queryByText(/Sign in/)).toBeNull();
  });

  it("says in a toast when the browser blocked the window, and leaves no dialog", async () => {
    anApp();
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    popup.open.mockReturnValue(null);
    await fromMenu("Reconnect");
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "The browser blocked the connect window. Allow pop-ups for this site, then try again.",
      ),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    // Pressing Reconnect again is the retry.
    popup.open.mockReturnValue(aWindow());
    await fromMenu("Reconnect");
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(popup.open).toHaveBeenCalledTimes(2);
    expect(dialog.getByRole("button", { name: "Waiting…" })).toBeDisabled();
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("a window closed before the sign-in closes the dialog, with no screen and no word", async () => {
    anApp();
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    const win = aWindow();
    popup.open.mockReturnValue(win);
    await fromMenu("Reconnect");
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    (win as { closed: boolean }).closed = true;
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(screen.queryByText(/was closed before/)).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  // `?reconnect=1`, the link the gateway prints for a connection that
  // must be signed in again. A browser lets no window open before a
  // press, so the dialog waits for one.
  it("a link that asks for it opens the dialog on arrival, and the window only on the press", async () => {
    anApp();
    show("svc2", { reconnect: true });
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByRole("heading", { name: "Reconnect “Stripe”" }),
    ).toBeInTheDocument();
    expect(popup.open).not.toHaveBeenCalled();
    // Nothing was tried yet: no problem to show, and nothing to wait on.
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(dialog.getByRole("status")).toBeEmptyDOMElement();
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();

    popup.open.mockReturnValue(aWindow());
    await userEvent.click(dialog.getByRole("button", { name: "Reconnect" }));
    expect(popup.open.mock.calls).toEqual([
      ["stripe", { connectionId: "svc2", vaultId: "v1" }],
    ]);
    expect(dialog.getByRole("status")).toHaveTextContent(
      /Finish in the window that opened/,
    );
    expect(dialog.getByRole("button", { name: "Waiting…" })).toBeDisabled();
  });

  it("opens no dialog on arrival when no link asked for it", async () => {
    anApp();
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(popup.open).not.toHaveBeenCalled();
  });

  it("a link that asks to reconnect a key opens nothing: a key has no sign-in", async () => {
    aKey();
    show("svc1", { reconnect: true });
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(popup.open).not.toHaveBeenCalled();
  });

  it("a key has no Reconnect", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    const menu = within(await screen.findByRole("menu"));
    expect(menu.queryByRole("menuitem", { name: "Reconnect" })).toBeNull();
  });
});

describe("a service: delete", () => {
  const openDelete = async () => {
    // The vault's name is in the warning.
    await screen.findAllByText("Engineering");
    await fromMenu("Delete");
    return within(await screen.findByRole("alertdialog"));
  };

  it("names the vault whose agent sessions lose the service", async () => {
    aKey();
    show();
    const dialog = await openDelete();
    expect(
      dialog.getByRole("heading", { name: "Delete Stripe test key?" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(
        "Agent sessions on Engineering that have it lose it on the next request. You can restore it from Recently deleted for 30 days.",
      ),
    ).toBeInTheDocument();
    expect(servicesApi.remove).not.toHaveBeenCalled();
  });

  it("deletes, then closes the panel over the list without asking for the service again", async () => {
    aKey();
    show();
    const dialog = await openDelete();
    servicesApi.remove.mockResolvedValue(undefined);
    servicesApi.get.mockClear();
    await userEvent.click(
      dialog.getByRole("button", { name: "Delete service" }),
    );
    // The list is the page on screen: the panel closes in place, over the
    // entry it had, so Back does not open a panel of nothing.
    await waitFor(() =>
      expect(nav.shallow.replace.mock.calls).toEqual([["/o/o1/v/v1/services"]]),
    );
    expect(nav.shallow.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(servicesApi.remove.mock.calls.map(([id]) => id)).toEqual(["svc1"]);
    expect(toast.success).toHaveBeenCalledWith("Service deleted");
    // The deleted service is not fetched again, and the panel never says
    // "not found" on its way out.
    expect(servicesApi.get).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("heading", { name: "Service not found" }),
    ).toBeNull();
  });

  it("explains a refused delete in the dialog, and stays on the page", async () => {
    aKey();
    show();
    const dialog = await openDelete();
    servicesApi.remove.mockRejectedValue(refusal(403));
    await userEvent.click(
      dialog.getByRole("button", { name: "Delete service" }),
    );
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent(
      "You do not have permission to change this service.",
    );
    expect(alert).not.toHaveTextContent("policy rule");
    expect(nav.router.replace).not.toHaveBeenCalled();
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    // The page is still there, behind the open dialog.
    expect(
      screen.getByRole("heading", {
        level: 2,
        name: "Stripe test key",
        hidden: true,
      }),
    ).toBeInTheDocument();
  });

  it("cannot be sent twice while the first delete is on its way", async () => {
    aKey();
    show();
    const dialog = await openDelete();
    let finish: () => void = () => undefined;
    servicesApi.remove.mockImplementation(
      () => new Promise<void>((resolve) => (finish = resolve)),
    );
    const button = dialog.getByRole("button", { name: "Delete service" });
    await userEvent.click(button);
    const busy = await dialog.findByRole("button", { name: "Deleting…" });
    expect(busy).toBeDisabled();
    await userEvent.click(busy);
    // Escape does not close a dialog whose call is still running.
    await userEvent.keyboard("{Escape}");
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(servicesApi.remove).toHaveBeenCalledTimes(1);
    finish();
    await waitFor(() => expect(nav.shallow.replace).toHaveBeenCalled());
  });
});

describe("a service: plain HTTP, under Advanced", () => {
  const advanced = () => screen.findByRole("button", { name: "Advanced" });
  /** The setting, with Advanced opened when it is closed. */
  const plainHttp = async () => {
    const trigger = await advanced();
    if (trigger.getAttribute("aria-expanded") !== "true")
      await userEvent.click(trigger);
    return within(await screen.findByRole("region", { name: "Advanced" }));
  };
  const theSwitch = async () =>
    (await plainHttp()).getByRole("switch", { name: "Allow over plain HTTP" });

  it("is closed until asked for, then shows the stored value", async () => {
    aKey();
    show();
    expect(await advanced()).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("switch")).toBeNull();
    expect(await theSwitch()).toHaveAttribute("aria-checked", "false");
    expect((await plainHttp()).getByText(/Off by default/)).toBeInTheDocument();
  });

  // One that is on is not on unseen.
  it("starts open for a service that has it on", async () => {
    servicesApi.get.mockResolvedValue({ ...KEY, allowPlainHttp: true });
    servicesApi.permissions.mockResolvedValue(KEY_PERMISSIONS);
    sessionsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    vaultsApi.get.mockResolvedValue(ENGINEERING);
    show();
    expect(await advanced()).toHaveAttribute("aria-expanded", "true");
    expect(
      screen.getByRole("switch", { name: "Allow over plain HTTP" }),
    ).toHaveAttribute("aria-checked", "true");
  });

  // The panel paints from the list's row, which can be older than the
  // service's own read: on is never left unseen.
  it("opens when the service's own read says on, after its row in a list said off", async () => {
    aKey();
    let answer: (service: ServiceDetails) => void = () => undefined;
    servicesApi.get.mockReturnValue(
      new Promise<ServiceDetails>((resolve) => {
        answer = resolve;
      }),
    );
    show("svc1", {}, listed(KEY));
    expect(await advanced()).toHaveAttribute("aria-expanded", "false");
    answer({ ...KEY, allowPlainHttp: true });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Advanced" })).toHaveAttribute(
        "aria-expanded",
        "true",
      ),
    );
    // Closed by the person, it stays closed.
    await userEvent.click(screen.getByRole("button", { name: "Advanced" }));
    expect(screen.getByRole("button", { name: "Advanced" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  // An app's hosts are its vendor's own, always HTTPS.
  it("is not offered for an app, unless it is already on", async () => {
    anApp();
    const { unmount } = show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    expect(screen.queryByRole("button", { name: "Advanced" })).toBeNull();
    unmount();

    servicesApi.get.mockResolvedValue({ ...APP, allowPlainHttp: true });
    show("svc2");
    expect(await advanced()).toHaveAttribute("aria-expanded", "true");
  });

  it("a flip sends exactly the one field, waits disabled, then shows what was stored", async () => {
    aKey();
    let finish: (service: Service) => void = () => undefined;
    servicesApi.setPlainHttp.mockReturnValue(
      new Promise<Service>((resolve) => {
        finish = resolve;
      }),
    );
    show();
    const sw = await theSwitch();
    await userEvent.click(sw);

    expect(servicesApi.setPlainHttp).toHaveBeenCalledTimes(1);
    expect(firstCall(servicesApi.setPlainHttp)).toEqual(["svc1", true]);
    // While the call runs: shows the value asked for, and takes no second flip.
    expect(sw).toHaveAttribute("aria-checked", "true");
    expect(sw).toBeDisabled();
    await userEvent.click(sw);
    expect(servicesApi.setPlainHttp).toHaveBeenCalledTimes(1);

    servicesApi.get.mockResolvedValue({ ...KEY, allowPlainHttp: true });
    finish({ ...KEY, allowPlainHttp: true });
    await waitFor(() => expect(sw).toBeEnabled());
    expect(sw).toHaveAttribute("aria-checked", "true");
    expect(toast.success).toHaveBeenCalledWith(
      "Plain HTTP allowed for this service",
    );
  });

  it("the request body is exactly { allowPlainHttp }", async () => {
    // The API function itself, not its mock: what goes on the wire.
    const real = await vi.importActual<typeof import("@/lib/api/v2-services")>(
      "@/lib/api/v2-services",
    );
    const fetchMock = vi.fn<typeof fetch>(() =>
      Promise.resolve(
        new Response(JSON.stringify({ ...KEY, allowPlainHttp: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      await real.setPlainHttp("svc1", true);
    } finally {
      vi.unstubAllGlobals();
    }
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toMatch(/\/v2\/services\/svc1$/);
    expect(init?.method).toBe("PATCH");
    expect(JSON.parse(String(init?.body))).toEqual({ allowPlainHttp: true });
  });

  it("a refusal shows our sentence and the switch goes back to the stored value", async () => {
    aKey();
    servicesApi.setPlainHttp.mockRejectedValue(refusal(403));
    show();
    const sw = await theSwitch();
    await userEvent.click(sw);

    expect(await (await plainHttp()).findByRole("alert")).toHaveTextContent(
      "You do not have permission to change this service.",
    );
    expect(screen.queryByText(API_SENTENCE)).toBeNull();
    expect(sw).toHaveAttribute("aria-checked", "false");
    expect(sw).toBeEnabled();
  });

  it("a failure we cannot explain gives the request id", async () => {
    aKey();
    servicesApi.setPlainHttp.mockRejectedValue(refusal(500));
    show();
    await userEvent.click(await theSwitch());
    const alert = await (await plainHttp()).findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not change plain HTTP. Nothing changed. Try again.",
    );
    expect(alert).toHaveTextContent("Request id: req-7");
  });
});

describe("a service: the header and facts, as the mock", () => {
  /** The value beside a term of the service's facts: the term is a `dt`. */
  const fact = (term: string) =>
    screen.getByText(term, { selector: "dt" }).nextElementSibling;

  it("draws a key tile beside a key's name, and the app's mark beside an app's", async () => {
    // The panel is drawn over the page, outside what `render` returns.
    aKey();
    const { unmount } = show();
    const heading = await screen.findByRole("heading", {
      level: 2,
      name: "Stripe test key",
    });
    const tile = heading.previousElementSibling as HTMLElement;
    expect(tile).toHaveAttribute("aria-hidden", "true");
    expect(tile.querySelector("svg")).not.toBeNull();
    expect(document.querySelector("img")).toBeNull();
    unmount();

    anApp();
    show("svc2");
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    await waitFor(() =>
      expect(
        document.querySelector('img[src*="/icons/stripe.svg"]'),
      ).not.toBeNull(),
    );
  });

  it("puts a More menu at the top: Rename, then Delete apart, in the destructive colour", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    // No Manage button: Permissions is a tab. Delete is in the menu, not
    // a button of the header.
    expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "More" }));
    const menu = within(await screen.findByRole("menu"));
    expect(
      menu.getAllByRole("menuitem").map((item) => item.textContent),
    ).toEqual(["Rename", "Delete"]);
    expect(menu.getByRole("menuitem", { name: "Delete" })).toHaveClass(
      "text-destructive",
    );
    expect(menu.getByRole("separator")).toBeInTheDocument();
  });

  it("shows the value as dots alone, with no words or date beside them", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    const value = fact("Value") as HTMLElement;
    expect(value).toHaveTextContent(/^•+HiddenReplace$/);
    expect(within(value).getByText(/^•+$/)).toHaveAttribute(
      "aria-hidden",
      "true",
    );
    // Replace ends the row.
    const replace = within(value).getByRole("button", { name: "Replace" });
    expect(value.lastElementChild).toBe(replace);
    expect(replace).toHaveClass("shrink-0");
    expect(value.querySelector("time")).toBeNull();
  });

  it("shows Sent as and who added a key, from the service's answer", async () => {
    aKey();
    servicesApi.get.mockResolvedValue({
      ...KEY,
      sentAs: "Authorization: Bearer ••••",
      addedBy: { name: "Maya R." },
    });
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    expect(fact("Sent as")).toHaveTextContent(/^Authorization: Bearer ••••$/);
    expect(fact("Added")).toHaveTextContent(/^Maya R\. on /);
  });

  it("keeps Sent as's place while it paints from the list, so nothing under it moves", async () => {
    aKey();
    let answer: (service: ServiceDetails) => void = () => undefined;
    servicesApi.get.mockReturnValue(
      new Promise<ServiceDetails>((resolve) => {
        answer = resolve;
      }),
    );
    show("svc1", {}, listed(KEY));
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    // The row's line is there, its words on their way.
    expect(fact("Sent as")?.querySelector('[data-slot="skeleton"]')).not.toBe(
      null,
    );
    answer({ ...KEY, sentAs: "X-Api-Key: ••••" });
    await waitFor(() =>
      expect(fact("Sent as")).toHaveTextContent(/^X-Api-Key: ••••$/),
    );
  });

  it("an app painted from the list holds no Sent as: it never has one", async () => {
    anApp();
    servicesApi.get.mockReturnValue(new Promise<ServiceDetails>(() => {}));
    show("svc2", {}, listed(APP));
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    expect(screen.queryByText("Sent as")).toBeNull();
  });

  it("leaves out Sent as, and names nobody, when the answer has neither (control)", async () => {
    aKey();
    servicesApi.get.mockResolvedValue({ ...KEY, sentAs: null, addedBy: null });
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    expect(screen.queryByText("Sent as")).toBeNull();
    // The row is there, with a date and nobody's name.
    expect(fact("Added")).toHaveTextContent(/\d/);
    expect(fact("Added")?.textContent).not.toMatch(/ on /);
  });

  it("shows the vault as a chip that links to it", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    const chip = within(fact("Vault") as HTMLElement);
    expect(
      await chip.findByRole("link", { name: "Engineering" }),
    ).toHaveAttribute("href", "/o/o1/v/v1");
    expect(chip.getByText("E")).toHaveAttribute("aria-hidden", "true");
  });
});

describe("a service: its level on the page", () => {
  it("shows the level in the header, and the chip opens the Permissions tab", async () => {
    aKey();
    servicesApi.get.mockResolvedValue({
      ...KEY,
      permissionSummary: aSummary({ service: "never" }),
    });
    show();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "What agents may do: Never. Change",
      }),
    );
    expect(
      await screen.findByRole("region", { name: "What agents may do" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Permissions" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("opens on Permissions when the link asked for them", async () => {
    aKey();
    show("svc1", { permissions: true });
    expect(
      await screen.findByRole("region", { name: "What agents may do" }),
    ).toBeInTheDocument();
    // The address already names the tab: nothing is moved.
    expect(nav.shallow.replace).not.toHaveBeenCalled();
  });

  it("says the listed sessions get nothing at Never, and when no level is set", async () => {
    aKey();
    servicesApi.get.mockResolvedValue({
      ...KEY,
      permissionSummary: aSummary({ service: "never" }),
    });
    const first = show();
    expect(
      await screen.findByText(
        "This service is set to Never, so these sessions do not get its credential.",
      ),
    ).toBeInTheDocument();
    first.unmount();

    servicesApi.get.mockResolvedValue({
      ...KEY,
      permissionSummary: aSummary({ service: null }),
    });
    show();
    expect(
      await screen.findByText(
        "Nobody set what agents may do with it yet, so these sessions do not get its credential.",
      ),
    ).toBeInTheDocument();
  });

  it("adds no such line when sessions do get the service", async () => {
    aKey();
    show();
    await screen.findByRole("region", { name: "Agent sessions that list it" });
    expect(screen.queryByText(/do not get its credential/)).toBeNull();
  });
});

describe("a service: agent sessions that list it", () => {
  const session = (id: string, name: string) => aSessionSummary({ id, name });

  const region = () =>
    within(screen.getByRole("region", { name: "Agent sessions that list it" }));

  it("lists the live sessions that list the service, each a link", async () => {
    aKey();
    sessionsApi.list.mockResolvedValue({
      data: [
        session("s1", "QA run"),
        aSessionSummary({
          id: "s2",
          name: "Coding run",
          expiresAt: "2026-12-25T10:00:00.000Z",
        }),
      ],
      nextCursor: null,
    });
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    expect(
      await region().findByRole("link", { name: "QA run" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/sessions?open=s1");
    // Only the sessions that list this service, and only the live ones.
    expect(sessionsApi.list.mock.calls[0]?.[0]).toMatchObject({
      vaultId: "v1",
      serviceId: "svc1",
      status: "live",
    });
    expect(region().getAllByText("Never used")).toHaveLength(2);
    expect(region().getByText("Until ended")).toBeInTheDocument();
    expect(screen.queryByText(/profile/i)).toBeNull();
    // One page: no link to the rest.
    expect(
      region().queryByRole("link", {
        name: "See every agent session on the vault",
      }),
    ).toBeNull();
  });

  it("says no live session lists it, and links to the vault's sessions", async () => {
    aKey();
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    expect(
      await region().findByText("No active agent session lists this service."),
    ).toBeInTheDocument();
    expect(
      region().getByRole("link", { name: "See agent sessions" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/sessions");
  });

  it("shows ten, then links to the vault's Agent sessions for the rest", async () => {
    aKey();
    sessionsApi.list.mockResolvedValue({
      data: Array.from({ length: 11 }, (_, n) => session(`s${n}`, `Run ${n}`)),
      nextCursor: "c2",
    });
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    await region().findByRole("link", { name: "Run 0" });
    expect(region().queryByRole("link", { name: "Run 10" })).toBeNull();
    expect(
      region().getByRole("link", {
        name: "See every agent session on the vault",
      }),
    ).toHaveAttribute("href", "/o/o1/v/v1/sessions");
  });

  it("draws a session's name as text, never as markup", async () => {
    aKey();
    sessionsApi.list.mockResolvedValue({
      data: [session("s1", '<img src=x onerror="alert(1)">')],
      nextCursor: null,
    });
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    expect(
      await region().findByRole("link", {
        name: '<img src=x onerror="alert(1)">',
      }),
    ).toBeInTheDocument();
    expect(document.querySelector("img[src='x']")).toBeNull();
  });

  it("keeps the page when the sessions fail, and retries in place", async () => {
    aKey();
    sessionsApi.list.mockRejectedValue(refusal(500));
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe test key" });
    expect(
      await region().findByText(/Could not load the agent sessions/),
    ).toBeInTheDocument();
    expect(region().getByRole("alert")).toHaveTextContent("Request id: req-7");
    expect(screen.getByText("Value", { selector: "dt" })).toBeInTheDocument();
    sessionsApi.list.mockResolvedValue({
      data: [session("s1", "QA run")],
      nextCursor: null,
    });
    await userEvent.click(region().getByRole("button", { name: "Try again" }));
    expect(
      await region().findByRole("link", { name: "QA run" }),
    ).toBeInTheDocument();
  });
});

describe("a service: replace the value", () => {
  const NEW_VALUE = "PLANTED-ui-replace-do-not-render";
  const dialog = () => screen.getByRole("alertdialog");
  const open = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(await screen.findByRole("button", { name: "Replace" }));
    return within(dialog());
  };

  it("puts Replace on a key's Value row, and none on an app (control)", async () => {
    aKey();
    const { unmount } = show();
    const replace = await screen.findByRole("button", { name: "Replace" });
    expect(
      screen.getByText("Value", { selector: "dt" }).nextElementSibling,
    ).toContainElement(replace);
    unmount();

    anApp();
    show();
    await screen.findByRole("heading", { level: 2, name: "Stripe" });
    expect(screen.queryByRole("button", { name: "Replace" })).toBeNull();
  });

  it("a key has no Configure: its value is replaced", async () => {
    aKey();
    show();
    await screen.findByRole("button", { name: "Replace" });
    expect(
      screen.queryByRole("button", { name: /^(Configure|Reconnect)/ }),
    ).toBeNull();
    expect(screen.getByText("Works on", { selector: "dt" })).toBeVisible();
    expect(screen.queryByText("ID", { selector: "dt" })).toBeNull();
  });

  it("sends the value once with the version read, shows it working, then closes and forgets it", async () => {
    aKey();
    servicesApi.get.mockResolvedValue({ ...KEY, version: 4 });
    let finish: (service: ServiceDetails) => void = () => undefined;
    servicesApi.replaceValue.mockReturnValue(
      new Promise<ServiceDetails>((resolve) => {
        finish = resolve;
      }),
    );
    const user = userEvent.setup();
    show();
    const d = await open(user);
    expect(d.getByRole("button", { name: "Replace" })).toBeDisabled();
    const field = d.getByLabelText("Key");
    expect(field).toHaveAttribute("type", "password");
    expect(field).toHaveAttribute("autocomplete", "off");
    await user.type(field, NEW_VALUE);
    await user.click(d.getByRole("button", { name: "Replace" }));

    expect(servicesApi.replaceValue).toHaveBeenCalledTimes(1);
    expect(firstCall(servicesApi.replaceValue)).toEqual([
      "svc1",
      { value: NEW_VALUE },
      4,
    ]);
    const working = d.getByRole("button", { name: /Replacing/ });
    expect(working).toBeDisabled();
    expect(d.getByRole("button", { name: "Cancel" })).toBeDisabled();

    finish({ ...KEY, version: 5, rotatedAt: "2026-11-27T10:00:00.000Z" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(toast.success).toHaveBeenCalledWith("Value replaced");
    expect(document.body.textContent).not.toContain(NEW_VALUE);

    // Opened again, the field is empty.
    const again = await open(user);
    expect(again.getByLabelText("Key")).toHaveValue("");
  });

  it("a stale version says so in our words and keeps the dialog open", async () => {
    aKey();
    servicesApi.replaceValue.mockRejectedValue(refusal(409));
    const user = userEvent.setup();
    show();
    const d = await open(user);
    await user.type(d.getByLabelText("Key"), NEW_VALUE);
    await user.click(d.getByRole("button", { name: "Replace" }));
    expect(await d.findByRole("alert")).toHaveTextContent(
      "This key changed since you opened it.",
    );
    expect(d.queryByText(API_SENTENCE)).toBeNull();
    expect(dialog()).toBeInTheDocument();
  });

  it("Cancel sends nothing and the field is empty when it opens again", async () => {
    aKey();
    const user = userEvent.setup();
    show();
    const d = await open(user);
    await user.type(d.getByLabelText("Key"), NEW_VALUE);
    await user.click(d.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(servicesApi.replaceValue).not.toHaveBeenCalled();
    const again = await open(user);
    expect(again.getByLabelText("Key")).toHaveValue("");
  });
});
