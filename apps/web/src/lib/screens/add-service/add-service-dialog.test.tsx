// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { existsSync } from "node:fs";
import path from "node:path";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { queryKeysFor } from "@/lib/api/keys";
import type { V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type {
  Service,
  ServicePermissions,
  NewKey,
  PermissionsWrite,
} from "@/lib/api/v2-services";
import type { Vault } from "@/lib/api/v2-vaults";
import type { AddServiceStart } from "./add-service-words";
import {
  aSummary,
  permissionsAt,
} from "@/lib/screens/services/service-fixtures";

const hasPrivate = existsSync(
  path.resolve(import.meta.dirname, "../../../private"),
);

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
import { toast } from "sonner";

const vaultsApi = vi.hoisted(() => ({
  pick: vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);
// The request link of this build. Pinned, so the run reads the same
// whatever the environment sets.
vi.mock("@/lib/components/request-app-slot", async () => {
  const { LocalRequestAppSlot } =
    await import("@/lib/components/request-app-slot-local");
  return { RequestAppSlot: LocalRequestAppSlot };
});

const servicesApi = vi.hoisted(() => ({
  create:
    vi.fn<
      (vaultId: string, key: NewKey, idempotencyKey: string) => Promise<Service>
    >(),
  get: vi.fn<(id: string) => Promise<Service>>(),
  permissions: vi.fn<(id: string) => Promise<ServicePermissions>>(),
  putPermissions:
    vi.fn<
      (id: string, write: PermissionsWrite) => Promise<ServicePermissions>
    >(),
}));
vi.mock("@/lib/api/v2-services", () => servicesApi);

const appsApi = vi.hoisted(() => ({
  list: vi.fn<(vaultId?: string) => Promise<V2Page<App>>>(),
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: appsApi.list,
}));

// Each new key is numbered, so a test can tell a repeat from a new try.
const keys = vi.hoisted(() => ({ made: 0 }));
vi.mock("@/lib/api/idempotency-key", () => ({
  newIdempotencyKey: () => `idem-${++keys.made}`,
}));

const { AddServiceDialog } = await import("./add-service-dialog");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

// The vault picker's list scrolls its active row into view. jsdom has no
// layout, and no such method.
beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined;
});

const PLANTED = "sk_test_planted_0123456789";
const API_SENTENCE = "The vault already holds a service with this name.";

const vault = (id: string, name: string): Vault =>
  aVault({
    id,
    name,
    slug: name.toLowerCase(),
    sessionCount: 2,
    serviceCount: 3,
  });

const KEY: Service = {
  id: "svc7",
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

const app = (n: number, over: Partial<App> = {}): App => ({
  id: `app-${n}`,
  name: `App ${String(n).padStart(2, "0")}`,
  description: `What app ${n} does.`,
  icon: "/icons/app.svg",
  darkIcon: null,
  connection: "oauth",
  database: false,
  setup: "ready",
  available: true,
  ...over,
});
const APPS = [
  ...Array.from({ length: 17 }, (_, n) => app(n + 1)),
  app(18, { id: "github", name: "GitHub", setup: "needs_setup" }),
  app(19, {
    id: "postgres",
    name: "PostgreSQL",
    connection: "api_key",
    database: true,
  }),
];

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: API_SENTENCE,
    details: [],
    requestId: "req-7",
  });

const Harness = ({ start }: { start?: AddServiceStart }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open it
      </button>
      <AddServiceDialog
        vault={{ id: "v1", name: "Engineering", color: "navy" }}
        open={open}
        onOpenChange={setOpen}
        start={start}
      />
    </>
  );
};

const show = async (start?: AddServiceStart) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  // No wait between a person's actions. The default (`delay: 0`) hands
  // the machine back after every key and click, and on a loaded machine
  // each of those turns is slow: about half this file's time.
  const user = userEvent.setup({ delay: null });
  render(
    <QueryClientProvider client={client}>
      <Harness start={start} />
    </QueryClientProvider>,
  );
  await user.click(screen.getByRole("button", { name: "Open it" }));
  const dialog = within(await screen.findByRole("dialog"));
  return { client, user, dialog };
};

const openTab = async (
  user: ReturnType<typeof userEvent.setup>,
  name: string,
) => {
  await user.click(screen.getByRole("tab", { name }));
  return within(screen.getByRole("tabpanel", { name }));
};

/**
 * Fills the API key form with a key that passes every rule. Each field is
 * pasted, as a person pastes a key: one input event a field. Typed, the
 * three fields are 55 keystrokes, each with its own render of the form,
 * 0.8 to 1.8 s of a case that is about something else.
 */
const fillApiKey = async (
  user: ReturnType<typeof userEvent.setup>,
  panel: ReturnType<typeof within>,
) => {
  for (const [label, text] of [
    ["Name", "Stripe test key"],
    ["API key or secret", PLANTED],
    ["API host", "api.stripe.com"],
  ] as const) {
    await user.click(panel.getByLabelText(label));
    await user.paste(text);
  }
};

const sent = (n = 0) => servicesApi.create.mock.calls[n];

/** The dialog closed itself (the harness's `setOpen(false)`) once a service was made. */
const closed = () =>
  waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

afterEach(() => {
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
  vaultsApi.pick.mockReset();
  appsApi.list.mockReset();
  for (const fn of Object.values(servicesApi)) fn.mockReset();
  keys.made = 0;
});

const ready = () => {
  appsApi.list.mockResolvedValue({ data: APPS, nextCursor: null });
  vaultsApi.pick.mockResolvedValue({
    data: [vault("v1", "Engineering"), vault("v2", "Staging")],
    nextCursor: null,
  });
  servicesApi.permissions.mockResolvedValue(permissionsAt("allow"));
};

describe("Add service: the dialog", () => {
  it("is named, starts on the vault it was opened from, and opens on All services of four tabs, in words alone", async () => {
    ready();
    const { dialog } = await show();
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Add to a vault");
    expect(
      dialog.getByRole("combobox", { name: "Add to a vault" }),
    ).toHaveTextContent("Engineering");
    expect(dialog.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "All services",
      "API key",
      "LLM key",
      "Database",
    ]);
    expect(dialog.getByRole("tab", { name: "All services" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // No tab has a mark beside its words.
    for (const tab of dialog.getAllByRole("tab"))
      expect(tab.querySelector("svg")).toBeNull();
  });

  it("adds to the vault picked in the title, not the one it opened from", async () => {
    ready();
    // No app is looked at here: the first tab's page of tiles cost about a
    // second to draw, so this case opens on an empty list.
    appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
    servicesApi.create.mockResolvedValue({ ...KEY, vaultId: "v2" });
    const { user, dialog } = await show();
    await user.click(dialog.getByRole("combobox", { name: "Add to a vault" }));
    await user.click(await screen.findByRole("option", { name: "Staging" }));
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add service" }));
    await waitFor(() => expect(servicesApi.create).toHaveBeenCalledTimes(1));
    expect(sent()?.[0]).toBe("v2");
    await closed();
  });
});

describe("Add service: All services", () => {
  /** The tiles' names, in the order drawn. */
  const names = (dialog: Awaited<ReturnType<typeof show>>["dialog"]) =>
    dialog
      .getAllByRole("listitem")
      .map((item) => item.querySelector("[title]")?.getAttribute("title"));

  it("lists the LLM providers, the apps and the databases together, the providers first", async () => {
    ready();
    const { user, dialog } = await show();
    await dialog.findByText("App 01");
    expect(
      dialog.getByRole("searchbox", { name: "Find a service" }),
    ).toHaveAttribute("placeholder", "Search services");
    // 18 apps, a database and two providers, after the request tile.
    expect(dialog.getByText("1 to 15 of 21 services")).toBeInTheDocument();
    expect(dialog.getAllByRole("listitem")[0]).toHaveTextContent(
      "Request an app",
    );
    expect(names(dialog).slice(1, 4)).toEqual([
      "Anthropic",
      "OpenAI",
      "GitHub",
    ]);
    // The database is here too, found by its name.
    await user.type(
      dialog.getByRole("searchbox", { name: "Find a service" }),
      "postgre",
    );
    expect(
      dialog.getByRole("button", { name: /PostgreSQL.*Database/ }),
    ).toBeInTheDocument();
    expect(dialog.getByText("1 of 1 service")).toBeInTheDocument();
  });

  it("a provider's tile opens the LLM key tab, and connects nothing", async () => {
    ready();
    const opened = opensWindow(fakeWindow());
    const { user, dialog } = await show();
    await user.click(await dialog.findByRole("button", { name: "Anthropic" }));
    expect(dialog.getByRole("tab", { name: "LLM key" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      within(screen.getByRole("tabpanel", { name: "LLM key" })).getByRole(
        "region",
        { name: "Anthropic" },
      ),
    ).toBeInTheDocument();
    // A double click is the same press: no window, no connect step.
    await openTab(user, "All services");
    await user.dblClick(await dialog.findByRole("button", { name: "OpenAI" }));
    expect(dialog.getByRole("tab", { name: "LLM key" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(opened).not.toHaveBeenCalled();
    opened.mockRestore();
  });

  it("an app is picked and connected on All services, and is no pick of the Database tab", async () => {
    ready();
    const opened = opensWindow(fakeWindow());
    const { user, dialog } = await show();
    const connect = () => dialog.getByRole("button", { name: "Connect" });
    await dialog.findByText("App 01");
    expect(connect()).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: "App 02" }));
    expect(connect()).toBeEnabled();
    // The Database tab has no app picked.
    const databases = await openTab(user, "Database");
    expect(databases.getByRole("button", { name: "Connect" })).toBeDisabled();
    await openTab(user, "All services");
    await user.click(connect());
    expect(
      new URL(String(opened.mock.calls[0]?.[0]), "http://x").pathname,
    ).toBe("/app-connect/app-2");
    opened.mockRestore();
  });

  it("the providers are not on the Database tab", async () => {
    ready();
    const { user } = await show();
    const panel = await openTab(user, "Database");
    await panel.findAllByRole("listitem");
    expect(panel.queryByRole("button", { name: "Anthropic" })).toBeNull();
    expect(panel.queryByRole("button", { name: "OpenAI" })).toBeNull();
  });
});

describe("Add service: the tiles", () => {
  it("shows fifteen tiles and a pager, after the request tile that leads every page", async () => {
    ready();
    const { user, dialog } = await show();
    // GitHub is a leading app: it comes before the alphabetical rest, after
    // the two providers.
    expect(await dialog.findByText("GitHub")).toBeInTheDocument();
    expect(dialog.getAllByRole("listitem")[0]).toHaveTextContent(
      "Request an app",
    );
    expect(dialog.getAllByRole("listitem")[3]).toHaveTextContent("GitHub");
    expect(dialog.getAllByRole("listitem")).toHaveLength(16);
    expect(dialog.getByText("1 to 15 of 21 services")).toBeInTheDocument();
    expect(
      dialog.getByRole("button", { name: "Previous page of services" }),
    ).toBeDisabled();
    await user.click(
      dialog.getByRole("button", { name: "Next page of services" }),
    );
    expect(dialog.getByText("16 to 21 of 21 services")).toBeInTheDocument();
    // The request tile and the last six.
    expect(dialog.getAllByRole("listitem")).toHaveLength(7);
    expect(dialog.getAllByRole("listitem")[0]).toHaveTextContent(
      "Request an app",
    );
    expect(
      dialog.getByRole("button", { name: "Next page of services" }),
    ).toBeDisabled();
  });

  it("asks for the picked vault's apps, and offers none the organization does not let it connect", async () => {
    ready();
    appsApi.list.mockImplementation(async (vaultId) => ({
      data: APPS.map((one) =>
        vaultId === "v2" && one.id === "github"
          ? { ...one, available: false }
          : one,
      ),
      nextCursor: null,
    }));
    const { user, dialog } = await show();
    const search = await dialog.findByRole("searchbox", {
      name: "Find a service",
    });
    await user.type(search, "git");
    expect(await dialog.findByText("GitHub")).toBeInTheDocument();
    expect(appsApi.list).toHaveBeenLastCalledWith("v1");

    await user.click(dialog.getByRole("combobox", { name: "Add to a vault" }));
    await user.click(await screen.findByRole("option", { name: "Staging" }));
    await waitFor(() => expect(appsApi.list).toHaveBeenLastCalledWith("v2"));
    await waitFor(() =>
      expect(dialog.queryByText("GitHub")).not.toBeInTheDocument(),
    );
  });

  it("finds by name from the first page again, and offers to request what is missing", async () => {
    ready();
    const { user, dialog } = await show();
    await dialog.findByText("App 01");
    await user.click(
      dialog.getByRole("button", { name: "Next page of services" }),
    );
    const search = dialog.getByRole("searchbox", { name: "Find a service" });
    await user.type(search, "githu");
    expect(dialog.getByText("1 of 1 service")).toBeInTheDocument();
    expect(dialog.getByText("GitHub")).toBeInTheDocument();
    expect(dialog.queryByText("App 01")).not.toBeInTheDocument();

    await user.clear(search);
    // The search was made on page 2. It starts over from the first page.
    expect(dialog.getByText("1 to 15 of 21 services")).toBeInTheDocument();
    await user.type(search, "Zendesk");
    expect(
      dialog.getByText("No service matches. Request it:"),
    ).toBeInTheDocument();
    expect(dialog.getByText("No services")).toBeInTheDocument();
    const request = dialog.getByRole("link", { name: /Request an app/ });
    const url = new URL(request.getAttribute("href") ?? "");
    expect(url.origin).toBe("https://github.com");
    expect(url.searchParams.get("title")).toBe("App request: Zendesk");
    expect(request).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("an app that needs setup is words, not a button", async () => {
    ready();
    const { dialog } = await show();
    await dialog.findByText("GitHub");
    expect(
      dialog.queryByRole("button", { name: /GitHub/ }),
    ).not.toBeInTheDocument();
    const github = dialog.getByText("GitHub").closest("li");
    // Said in words, not by its dim color alone.
    expect(github).toHaveTextContent("Needs setup");
  });

  it("lists the databases alone on their tab, in their own words", async () => {
    ready();
    const win = fakeWindow();
    const opened = opensWindow(win);
    const { user, dialog } = await show();
    await dialog.findByText("App 01");

    const panel = await openTab(user, "Database");
    expect(
      panel.getByRole("searchbox", { name: "Find a database" }),
    ).toHaveAttribute("placeholder", "Search databases");
    // The request tile and the one database: no app is listed here.
    expect(panel.getAllByRole("listitem")).toHaveLength(2);
    expect(panel.getByText("1 of 1 database")).toBeInTheDocument();
    expect(panel.queryByText("App 01")).not.toBeInTheDocument();
    const connect = panel.getByRole("button", { name: "Connect" });
    expect(connect).toBeDisabled();
    await user.click(panel.getByRole("button", { name: /PostgreSQL/ }));
    expect(connect).toBeEnabled();

    // Its tile is on All services too: it is the pick there as well.
    const all = await openTab(user, "All services");
    expect(all.getByRole("button", { name: "Connect" })).toBeEnabled();

    await user.click(
      (await openTab(user, "Database")).getByRole("button", {
        name: "Connect",
      }),
    );
    expect(
      new URL(String(opened.mock.calls[0]?.[0]), "http://x").pathname,
    ).toBe("/app-connect/postgres");
    opened.mockRestore();
  });

  it("a link that names a database opens its tab, with it picked", async () => {
    ready();
    const { dialog } = await show({ app: "postgres" });
    expect(
      await dialog.findByRole("button", { name: /PostgreSQL/, pressed: true }),
    ).toBeInTheDocument();
    expect(dialog.getByRole("tab", { name: "Database" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      dialog.getByRole("searchbox", { name: "Find a database" }),
    ).toHaveValue("PostgreSQL");
    expect(dialog.getByRole("button", { name: "Connect" })).toBeEnabled();
  });

  // A server error is tried once more before the screen says so.
  it("a list that fails twice says so with its request id, and Try again reads it again", async () => {
    ready();
    appsApi.list.mockReset();
    appsApi.list.mockRejectedValueOnce(refusal(500));
    appsApi.list.mockRejectedValueOnce(refusal(500));
    appsApi.list.mockResolvedValue({ data: APPS, nextCursor: null });
    const { user, dialog } = await show();
    expect(
      await dialog.findByText("Could not load the services"),
    ).toBeInTheDocument();
    expect(appsApi.list).toHaveBeenCalledTimes(2);
    expect(dialog.getByText("req-7")).toBeInTheDocument();
    expect(dialog.queryByText(API_SENTENCE)).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: /Try again/ }));
    expect(await dialog.findByText("App 01")).toBeInTheDocument();
  });

  it("a double click on a tile is the pick and Connect in one", async () => {
    ready();
    const opened = opensWindow(fakeWindow());
    const { user, dialog } = await show();
    await user.dblClick(await dialog.findByRole("button", { name: "App 02" }));
    // One window, opened in the click itself.
    expect(opened).toHaveBeenCalledTimes(1);
    expect(
      dialog.getByRole("heading", { name: "Connect App 02 to Engineering" }),
    ).toBeInTheDocument();
  });

  it("Connect opens the window at once, and the step waits on it with no way back until it is done", async () => {
    ready();
    const win = fakeWindow();
    const opened = opensWindow(win);
    const { user, dialog } = await show();
    // Connect waits for a tile; a pressed tile is marked, and Connect goes on.
    const connect = dialog.getByRole("button", { name: "Connect" });
    expect(connect).toBeDisabled();
    expect(opened).not.toHaveBeenCalled();
    const tile = await dialog.findByRole("button", { name: "App 02" });
    await user.click(tile);
    expect(tile).toHaveAttribute("aria-pressed", "true");
    expect(opened).not.toHaveBeenCalled();
    await user.click(connect);
    // The window opens in the press itself, so the browser lets it through.
    expect(opened).toHaveBeenCalledTimes(1);
    const heading = dialog.getByRole("heading", {
      name: "Connect App 02 to Engineering",
    });
    expect(heading).toHaveFocus();
    expect(dialog.getByText("What app 2 does.")).toBeInTheDocument();
    expect(dialog.queryByRole("tab")).not.toBeInTheDocument();
    expect(
      dialog.getByRole("combobox", { name: "Add to a vault" }),
    ).toBeDisabled();
    expect(
      dialog.getByText(/Finish in the window that opened/),
    ).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: /Connecting/ })).toBeDisabled();
    // Nothing to press but the way to the window: no way back, no retry.
    expect(
      dialog.queryByRole("button", { name: "Back to the apps" }),
    ).not.toBeInTheDocument();
    expect(
      dialog.queryByRole("button", { name: "Try again" }),
    ).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Show the window" }));
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(servicesApi.create).not.toHaveBeenCalled();

    // Once the window is closed, the person is back on their services.
    win.closed = true;
    await closed();
    opened.mockRestore();
  });
});

describe("Add service: opened from a link", () => {
  it("a host opens the API key form with the host filled in", async () => {
    ready();
    const { dialog } = await show({ host: "api.stripe.com" });
    expect(dialog.getByRole("tab", { name: "API key" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const panel = within(dialog.getByRole("tabpanel", { name: "API key" }));
    expect(panel.getByLabelText("API host")).toHaveValue("api.stripe.com");
    // Only the host is filled in: the rest is the person's to type, and no
    // example can replace the host.
    expect(panel.getByLabelText("Name")).toHaveValue("");
    expect(panel.getByLabelText("API key or secret")).toHaveValue("");
    expect(panel.queryByText("Start from an example")).toBeNull();
    expect(servicesApi.create).not.toHaveBeenCalled();
  });

  it("an app the vault can connect is picked, found by its name, and Connect opens its window", async () => {
    ready();
    const win = fakeWindow();
    const opened = opensWindow(win);
    const { user, dialog } = await show({ app: "app-2" });
    expect(dialog.getByRole("tab", { name: "All services" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      await dialog.findByRole("button", { name: "App 02", pressed: true }),
    ).toBeInTheDocument();
    expect(
      dialog.getByRole("searchbox", { name: "Find a service" }),
    ).toHaveValue("App 02");
    expect(dialog.getAllByRole("button", { pressed: true })).toHaveLength(1);
    // Nothing opens until the person presses Connect.
    expect(opened).not.toHaveBeenCalled();
    const connect = dialog.getByRole("button", { name: "Connect" });
    expect(connect).toBeEnabled();
    await user.click(connect);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(
      new URL(String(opened.mock.calls[0]?.[0]), "http://x").pathname,
    ).toBe("/app-connect/app-2");
    opened.mockRestore();
  });

  it.each([
    ["the list does not hold", "app-99", APPS],
    [
      "the organization does not let this vault connect",
      "app-2",
      APPS.map((one) =>
        one.id === "app-2" ? { ...one, available: false } : one,
      ),
    ],
  ])("an app %s is not picked", async (_why, id, apps) => {
    ready();
    appsApi.list.mockResolvedValue({ data: apps, nextCursor: null });
    const opened = vi.spyOn(window, "open");
    const { dialog } = await show({ app: id });
    // The whole list, with nothing in the search and nothing pressed.
    expect(
      await dialog.findByRole("button", { name: "App 01" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByRole("searchbox", { name: "Find a service" }),
    ).toHaveValue("");
    expect(dialog.queryAllByRole("button", { pressed: true })).toHaveLength(0);
    expect(dialog.getByRole("button", { name: "Connect" })).toBeDisabled();
    expect(opened).not.toHaveBeenCalled();
    opened.mockRestore();
  });

  it("an app that still needs its OAuth app is found by its name, and is not picked", async () => {
    ready();
    const { dialog } = await show({ app: "github" });
    expect(await dialog.findByText("GitHub")).toBeInTheDocument();
    expect(dialog.getByText(/Needs setup/)).toBeInTheDocument();
    expect(
      dialog.getByRole("searchbox", { name: "Find a service" }),
    ).toHaveValue("GitHub");
    // Its tile is words, with nothing to press, so Connect has nothing to
    // connect.
    expect(dialog.queryByRole("button", { name: /GitHub/ })).toBeNull();
    expect(dialog.queryAllByRole("button", { pressed: true })).toHaveLength(0);
    expect(dialog.getByRole("button", { name: "Connect" })).toBeDisabled();
  });
});

/** A connect window that stays open until a test closes it. */
const fakeWindow = () => {
  const win = { closed: false, focus: vi.fn() };
  return win;
};

/**
 * The fake as `window.open` hands it back. The step reads only `closed` and
 * `focus`, so this is the one place the fake is called a whole window.
 */
const asWindow = (win: Pick<Window, "closed" | "focus">) =>
  win as unknown as Window;

/** `window.open` answers with this window. */
const opensWindow = (win: Pick<Window, "closed" | "focus">) =>
  vi.spyOn(window, "open").mockReturnValue(asWindow(win));

/** What today's connect window sends its opener on success. */
const connectedMessage = (provider: string, connectionId?: string) =>
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      data: { type: "app-connected", provider, connectionId },
    }),
  );

const APP_SERVICE: Service = {
  id: "conn-9",
  vaultId: "v1",
  source: null,
  keyPermissions: null,
  kind: "app",
  name: "App 02",
  app: "app-2",
  hosts: ["api.app2.example"],
  state: "ready",
  permissionSummary: aSummary({ service: "ask", allow: 2, ask: 1, never: 0 }),
  allowPlainHttp: false,
  createdAt: "2026-11-25T10:00:00.000Z",
  rotatedAt: "2026-11-25T10:00:00.000Z",
  lastUsedAt: null,
  enabled: true,
  version: 0,
  deletedAt: null,
  purgeAt: null,
};

/** Picks App 02 and presses Connect, which opens the window at once. */
const pickApp = async (
  user: ReturnType<typeof userEvent.setup>,
  dialog: ReturnType<typeof within>,
) => {
  await user.click(await dialog.findByRole("button", { name: "App 02" }));
  await user.click(dialog.getByRole("button", { name: "Connect" }));
};

describe("Add service: connecting an app", () => {
  it("opens the connect window for the picked vault, says the dialog closes when the app is connected, then closes", async () => {
    ready();
    const win = fakeWindow();
    const opened = opensWindow(win);
    servicesApi.get.mockResolvedValue(APP_SERVICE);
    const { user, dialog } = await show();
    await pickApp(user, dialog);

    expect(opened).toHaveBeenCalledTimes(1);
    const url = new URL(String(opened.mock.calls[0]?.[0]), "http://x");
    expect(url.pathname).toBe("/app-connect/app-2");
    expect(url.searchParams.get("vaultId")).toBe("v1");
    expect(url.searchParams.get("orgId")).toBeNull();
    // A pasted key is one more, never a new value for the one that is there.
    expect(url.searchParams.get("another")).toBe("1");
    expect(dialog.getByRole("status")).toHaveTextContent(
      /^Finish in the window that opened\. This dialog closes when App 02 is connected\.$/,
    );
    // The dialog stays open while the window is.
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    connectedMessage("app-2", "conn-9");
    // The connection is checked, then the dialog closes: nothing more to do.
    await closed();
    expect(servicesApi.get).toHaveBeenCalledWith("conn-9");
    expect(servicesApi.create).not.toHaveBeenCalled();
    opened.mockRestore();
  });

  // After a partial sign-in the window stays open and offers the sign-in
  // once more, when this dialog has closed on the first answer.
  it("reads the permissions again on a later answer of the same window, with no second toast", async () => {
    ready();
    const opened = opensWindow(fakeWindow());
    servicesApi.get.mockResolvedValue(APP_SERVICE);
    const { client, user, dialog } = await show();
    await pickApp(user, dialog);
    connectedMessage("app-2", "conn-9");
    await closed();
    const permissions = queryKeysFor({}).v2.permissions.detail("conn-9");
    client.setQueryData(permissions, {});
    expect(client.getQueryState(permissions)?.isInvalidated).toBe(false);

    connectedMessage("app-2");
    expect(client.getQueryState(permissions)?.isInvalidated).toBe(true);
    expect(toast.success).toHaveBeenCalledTimes(1);
    opened.mockRestore();
  });

  it("connects to the vault picked in the title, and a result in another vault is not taken", async () => {
    ready();
    const win = fakeWindow();
    const opened = opensWindow(win);
    // The window answers with a connection that is not in Staging.
    servicesApi.get.mockResolvedValue(APP_SERVICE);
    const { user, dialog } = await show();
    await user.click(dialog.getByRole("combobox", { name: "Add to a vault" }));
    await user.click(await screen.findByRole("option", { name: "Staging" }));
    await pickApp(user, dialog);
    const url = new URL(String(opened.mock.calls[0]?.[0]), "http://x");
    expect(url.searchParams.get("vaultId")).toBe("v2");

    connectedMessage("app-2", "conn-9");
    // Not taken: nothing was added, so the dialog closes and says so.
    await closed();
    expect(toast.error).toHaveBeenCalledWith(
      "App 02 was not added to Staging.",
    );
    expect(toast.success).not.toHaveBeenCalled();
    opened.mockRestore();
  });

  it("a forged message is not taken: another origin, a key's id, or another app's service", async () => {
    ready();
    const win = fakeWindow();
    const opened = opensWindow(win);
    const { user, dialog } = await show();
    await pickApp(user, dialog);

    // From another site: never read. The ids read, listed at the end, hold
    // no "x".
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://evil.example",
        data: { type: "app-connected", provider: "app-2", connectionId: "x" },
      }),
    );

    // From this site, naming the app picked, with the id of a key in the
    // picked vault whose app is the one picked: read, and not taken.
    servicesApi.get.mockResolvedValueOnce({
      ...KEY,
      vaultId: "v1",
      app: "app-2",
    });
    connectedMessage("app-2", KEY.id);
    await closed();
    expect(toast.error).toHaveBeenLastCalledWith(
      "App 02 was not added to Engineering.",
    );

    // The id of another app's connection in the picked vault: not taken.
    await user.click(screen.getByRole("button", { name: "Open it" }));
    const again = within(await screen.findByRole("dialog"));
    await pickApp(user, again);
    servicesApi.get.mockResolvedValueOnce({
      ...APP_SERVICE,
      id: "conn-github",
      app: "github",
    });
    connectedMessage("app-2", "conn-github");
    await closed();
    expect(toast.error).toHaveBeenCalledTimes(2);
    expect(toast.success).not.toHaveBeenCalled();
    expect(servicesApi.get.mock.calls.map(([id]) => id)).toEqual([
      KEY.id,
      "conn-github",
    ]);
    opened.mockRestore();
  });

  it("a closed window takes the person back to their services, with no screen and no word", async () => {
    ready();
    const win = fakeWindow();
    const opened = opensWindow(win);
    const { user, dialog } = await show();
    await pickApp(user, dialog);
    win.closed = true;
    await closed();
    // They closed it themselves: nothing to explain, nothing was read.
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(servicesApi.get).not.toHaveBeenCalled();
    expect(opened).toHaveBeenCalledTimes(1);
    // The next opening starts on the apps again, not on the stopped step.
    await user.click(screen.getByRole("button", { name: "Open it" }));
    const again = within(await screen.findByRole("dialog"));
    expect(await again.findByRole("button", { name: "App 02" })).toBeEnabled();
    opened.mockRestore();
  });

  it("an account already in the vault is not taken for a new one, and its permissions are read again", async () => {
    ready();
    const opened = opensWindow(fakeWindow());
    const { client, user, dialog } = await show();
    await pickApp(user, dialog);
    const permissions = queryKeysFor({}).v2.permissions.detail("conn-9");
    client.setQueryData(permissions, {});

    // The window names only a connection it created.
    connectedMessage("app-2");
    await closed();
    // The sign-in may have added some.
    expect(client.getQueryState(permissions)?.isInvalidated).toBe(true);
    expect(toast.success).toHaveBeenCalledWith(
      "This App 02 account was already in Engineering. It was updated.",
    );
    expect(toast.error).not.toHaveBeenCalled();
    expect(servicesApi.get).not.toHaveBeenCalled();
    opened.mockRestore();
  });

  it("a blocked window leaves the apps where they are, and a failed read closes with its reason", async () => {
    ready();
    const win = fakeWindow();
    const opened = vi.spyOn(window, "open").mockReturnValueOnce(null);
    servicesApi.get.mockRejectedValue(refusal(500));
    const { user, dialog } = await show();
    await pickApp(user, dialog);
    expect(opened).toHaveBeenCalledTimes(1);
    // Blocked: said in a toast, and the apps are still there to press
    // Connect again once pop-ups are allowed.
    expect(toast.error).toHaveBeenCalledWith(
      "The browser blocked the connect window. Allow pop-ups for this site, then try again.",
    );
    expect(
      dialog.queryByText(/Finish in the window that opened/),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    opened.mockReturnValue(asWindow(win));
    await user.click(dialog.getByRole("button", { name: "Connect" }));
    expect(opened).toHaveBeenCalledTimes(2);
    // Another app's window is not this one's answer: the step waits on,
    // and the ids read, listed at the end, hold no "conn-1".
    connectedMessage("app-3", "conn-1");
    expect(dialog.getByRole("button", { name: /Connecting/ })).toBeDisabled();

    connectedMessage("app-2", "conn-9");
    await closed();
    expect(toast.error).toHaveBeenLastCalledWith(
      "Could not connect App 02. Nothing was added to Engineering.",
    );
    expect(screen.queryByText(API_SENTENCE)).not.toBeInTheDocument();
    // The one id read is this app's, and its failed read is tried once more.
    expect(servicesApi.get.mock.calls.map(([id]) => id)).toEqual([
      "conn-9",
      "conn-9",
    ]);
    opened.mockRestore();
  });
});

describe("Add service: an API key", () => {
  it("is set to send the key as a bearer token, shows what is sent, and hides the key until the eye is pressed", async () => {
    ready();
    const { user } = await show();
    const panel = await openTab(user, "API key");
    const ways = panel.getByRole("radiogroup", { name: "Sent as" });
    expect(
      within(ways).getByRole("radio", { name: "Bearer token" }),
    ).toHaveAttribute("aria-checked", "true");
    // The picked row is the request line: its words, then the key field.
    expect(within(ways).getByText("Authorization: Bearer")).toBeInTheDocument();
    expect(within(ways).queryByText("Most common")).toBeNull();
    // The other rows show what they would carry, with the key as dots.
    expect(within(ways).getByText("X-API-Key:")).toBeInTheDocument();
    const key = panel.getByLabelText("API key or secret");
    expect(key).toHaveAttribute("type", "password");
    expect(key).toHaveAttribute("autocomplete", "off");
    const eye = panel.getByRole("button", { name: "Show the key" });
    expect(eye).toHaveAttribute("aria-pressed", "false");
    await user.click(eye);
    expect(key).toHaveAttribute("type", "text");
    expect(eye).toHaveAttribute("aria-pressed", "true");
  });

  it("an example fills the form, and a way has its own field", async () => {
    ready();
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await user.click(panel.getByRole("button", { name: "Telegram Bot" }));
    expect(panel.getByLabelText("Name")).toHaveValue("Telegram Bot");
    expect(panel.getByLabelText("API host")).toHaveValue("api.telegram.org");
    expect(
      within(panel.getByRole("radiogroup", { name: "Sent as" })).getByRole(
        "radio",
        {
          name: "URL path",
        },
      ),
    ).toHaveAttribute("aria-checked", "true");
    expect(panel.getByLabelText("Path")).toHaveValue("/bot{value}");
    // No line under the row: the row's height never changes with the way.
    expect(panel.queryByText(/where the key goes/)).toBeNull();
    // The path limit does not apply when the key is the path.
    expect(panel.queryByText("Limit to a path")).toBeNull();
    // An example moves the keyboard to the key.
    expect(panel.getByLabelText("API key or secret")).toHaveFocus();

    await user.click(panel.getByRole("button", { name: "Google Maps" }));
    expect(panel.getByLabelText("Parameter name")).toHaveValue("key");
    expect(panel.getByText("Limit to a path")).toBeInTheDocument();
    await user.type(panel.getByLabelText("API key or secret"), PLANTED);
    servicesApi.create.mockResolvedValue(KEY);
    await user.click(panel.getByRole("button", { name: "Add service" }));
    await waitFor(() => expect(servicesApi.create).toHaveBeenCalledTimes(1));
    expect(sent()?.[1]).toMatchObject({
      name: "Google Maps",
      hostPattern: "maps.googleapis.com",
      injectionConfig: { paramName: "key" },
    });
  });

  it("names what is missing in each field, and calls nothing", async () => {
    ready();
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await user.click(panel.getByRole("button", { name: "Add service" }));
    expect(panel.getByText("Give the key a name.")).toBeInTheDocument();
    expect(panel.getByText("Paste the key.")).toBeInTheDocument();
    expect(
      panel.getByText("Say which host the key is for."),
    ).toBeInTheDocument();
    expect(panel.getByLabelText("Name")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(panel.getByLabelText("Name")).toHaveAccessibleDescription(
      "Give the key a name.",
    );
    expect(panel.getByLabelText("Name")).toHaveFocus();
    expect(panel.getByLabelText("API key or secret")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(servicesApi.create).not.toHaveBeenCalled();
    // A problem goes as soon as the field is right.
    await user.type(panel.getByLabelText("Name"), "Key");
    expect(panel.queryByText("Give the key a name.")).not.toBeInTheDocument();
  });

  it("refuses a host with a scheme before any call", async () => {
    ready();
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await user.type(panel.getByLabelText("Name"), "Key");
    await user.type(panel.getByLabelText("API key or secret"), PLANTED);
    await user.type(panel.getByLabelText("API host"), "https://api.stripe.com");
    await user.click(panel.getByRole("button", { name: "Add service" }));
    expect(
      panel.getByText("Enter the host alone, without https://."),
    ).toBeInTheDocument();
    expect(servicesApi.create).not.toHaveBeenCalled();
  });

  it("sends the key once, then closes, and reads or writes no permissions", async () => {
    ready();
    servicesApi.create.mockResolvedValue(KEY);
    const { client, user } = await show();
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Limit to a path" }));
    const path = panel.getByLabelText("Path");
    expect(path).toHaveFocus();
    await user.type(path, "/v1/*");
    expect(
      panel.getByRole("button", { name: "Use on every path" }),
    ).toBeInTheDocument();
    await user.click(panel.getByRole("button", { name: "Add service" }));

    // Made: the dialog closes itself.
    await closed();
    expect(servicesApi.create).toHaveBeenCalledTimes(1);
    expect(sent()?.slice(0, 3)).toEqual([
      "v1",
      {
        kind: "api_key",
        name: "Stripe test key",
        value: PLANTED,
        hostPattern: "api.stripe.com",
        pathPattern: "/v1/*",
        injectionConfig: {
          headerName: "Authorization",
          valueFormat: "Bearer {value}",
        },
      },
      "idem-1",
    ]);

    // No permissions are read or written on the way out.
    expect(servicesApi.permissions).not.toHaveBeenCalled();
    expect(servicesApi.putPermissions).not.toHaveBeenCalled();

    // The key is on no part of the page, and in no cache.
    expect(document.body.innerHTML).not.toContain(PLANTED);
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain(PLANTED);
    await waitFor(() =>
      expect(client.getMutationCache().getAll()).toHaveLength(0),
    );
  });

  it("explains a refusal in its own words, keeps what was typed, and a retry repeats the same key", async () => {
    ready();
    servicesApi.create.mockRejectedValueOnce(refusal(409));
    servicesApi.create.mockResolvedValue(KEY);
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add service" }));

    const alert = await panel.findByRole("alert");
    expect(alert).toHaveTextContent(
      /may already have a service with this name/,
    );
    expect(alert).not.toHaveTextContent(API_SENTENCE);
    expect(alert).not.toHaveTextContent("req-7");
    expect(panel.getByLabelText("Name")).toHaveValue("Stripe test key");
    expect(panel.getByLabelText("API key or secret")).toHaveValue(PLANTED);

    // The same thing again is the same request: the API adds one service.
    await user.click(panel.getByRole("button", { name: "Add service" }));
    await closed();
    expect(servicesApi.create).toHaveBeenCalledTimes(2);
    expect([sent(0)?.[2], sent(1)?.[2]]).toEqual(["idem-1", "idem-1"]);
  });

  it("a changed form is a new request, and editing clears the last refusal", async () => {
    ready();
    servicesApi.create.mockRejectedValueOnce(refusal(409));
    servicesApi.create.mockResolvedValue({ ...KEY, name: "Stripe test key 2" });
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add service" }));
    await panel.findByRole("alert");
    await user.type(panel.getByLabelText("Name"), " 2");
    expect(panel.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(panel.getByRole("button", { name: "Add service" }));
    await closed();
    expect(servicesApi.create).toHaveBeenCalledTimes(2);
    expect([sent(0)?.[2], sent(1)?.[2]]).toEqual(["idem-1", "idem-2"]);
  });

  it("a failure it cannot explain gives the request id, and never the API's sentence", async () => {
    ready();
    servicesApi.create.mockRejectedValue(refusal(500));
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add service" }));
    const alert = await panel.findByRole("alert");
    expect(alert).toHaveTextContent("Could not add the service.");
    expect(alert).toHaveTextContent("req-7");
    expect(alert).not.toHaveTextContent(API_SENTENCE);
  });

  it("does not close, and does not send twice, while the call runs", async () => {
    ready();
    let finish: (service: Service) => void = () => undefined;
    servicesApi.create.mockImplementation(
      () =>
        new Promise<Service>((resolve) => {
          finish = resolve;
        }),
    );
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add service" }));
    const adding = await panel.findByRole("button", { name: "Adding…" });
    expect(adding).toBeDisabled();
    expect(panel.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(servicesApi.create).toHaveBeenCalledTimes(1);
    finish(KEY);
    // Once the call answers, the dialog closes.
    await closed();
    expect(servicesApi.create).toHaveBeenCalledTimes(1);
  });

  it("keeps what was typed while another tab is looked at, and forgets it when the dialog closes", async () => {
    ready();
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await user.type(panel.getByLabelText("API key or secret"), PLANTED);
    await openTab(user, "LLM key");
    expect(
      (await openTab(user, "API key")).getByLabelText("API key or secret"),
    ).toHaveValue(PLANTED);

    await user.keyboard("{Escape}");
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    expect(document.body.innerHTML).not.toContain(PLANTED);
    await user.click(screen.getByRole("button", { name: "Open it" }));
    await screen.findByRole("dialog");
    expect(
      (await openTab(user, "API key")).getByLabelText("API key or secret"),
    ).toHaveValue("");
  });
});

describe("Add service: an LLM key", () => {
  it("lists each provider with its two methods, and adds a key from its own line", async () => {
    ready();
    servicesApi.create.mockResolvedValue({
      ...KEY,
      kind: "llm_key",
      name: "Anthropic API key",
      app: "anthropic",
    });
    const { user } = await show();
    const panel = await openTab(user, "LLM key");
    const claude = within(panel.getByRole("region", { name: "Anthropic" }));
    const codex = within(panel.getByRole("region", { name: "OpenAI" }));
    expect(claude.getByText("Anthropic API key")).toBeInTheDocument();
    expect(codex.getByText("OpenAI API key")).toBeInTheDocument();
    expect(claude.getByRole("link", { name: /Get a key/ })).toHaveAttribute(
      "href",
      "https://platform.claude.com/settings/keys",
    );
    // The subscription line is private code (@private/llm-sign-in): in the
    // open-source build a provider offers its API key only.
    if (hasPrivate) {
      expect(claude.getByText("Claude subscription")).toBeInTheDocument();
      expect(codex.getByText("ChatGPT subscription")).toBeInTheDocument();
      expect(claude.getByRole("link", { name: /Get a plan/ })).toHaveAttribute(
        "href",
        "https://claude.ai/upgrade",
      );
      expect(codex.getByRole("link", { name: /Get a key/ })).toHaveAttribute(
        "href",
        "https://platform.openai.com/api-keys",
      );
      expect(codex.getByRole("link", { name: /Get a plan/ })).toHaveAttribute(
        "href",
        "https://chatgpt.com/pricing",
      );
      // Sign in is live on both lines (private/llm-sign-in/llm-sign-in-row.test.tsx has the flows).
      expect(
        claude.getByRole("button", {
          name: "Sign in with your Claude subscription",
        }),
      ).toBeEnabled();
      expect(
        codex.getByRole("button", {
          name: "Sign in with your ChatGPT subscription",
        }),
      ).toBeEnabled();
    } else {
      expect(claude.queryByText("Claude subscription")).toBeNull();
    }
    // No Add button at the foot: the line adds.
    expect(panel.queryByRole("button", { name: "Add service" })).toBeNull();

    // The button's name starts with its visible words (WCAG 2.5.3).
    await user.click(
      claude.getByRole("button", { name: "Add key, Anthropic API key" }),
    );
    const input = claude.getByLabelText("Anthropic API key");
    expect(input).toHaveFocus();
    expect(input).toHaveAttribute("type", "password");
    // The other provider's line stays open to use: a vault holds many keys.
    expect(
      codex.getByRole("button", { name: "Add key, OpenAI API key" }),
    ).toBeEnabled();
    expect(claude.getByRole("button", { name: "Add the key" })).toBeDisabled();
    await user.type(input, PLANTED);
    await user.click(claude.getByRole("button", { name: "Add the key" }));
    await closed();
    expect(servicesApi.create).toHaveBeenCalledTimes(1);
    // No name is sent: the API names the key by its kind, and nothing read
    // from the key goes into a name.
    expect(sent()?.slice(0, 3)).toEqual([
      "v1",
      { kind: "llm_key", value: PLANTED, provider: "anthropic" },
      "idem-1",
    ]);
  });

  it("while a key is on its way, every line waits", async () => {
    ready();
    let answer: (service: Service) => void = () => undefined;
    servicesApi.create.mockImplementation(
      () => new Promise<Service>((resolve) => (answer = resolve)),
    );
    const { user } = await show();
    const panel = await openTab(user, "LLM key");
    const claude = within(panel.getByRole("region", { name: "Anthropic" }));
    const codex = within(panel.getByRole("region", { name: "OpenAI" }));
    await user.click(
      claude.getByRole("button", { name: "Add key, Anthropic API key" }),
    );
    await user.type(claude.getByLabelText("Anthropic API key"), PLANTED);
    await user.click(claude.getByRole("button", { name: "Add the key" }));
    expect(
      codex.getByRole("button", { name: "Add key, OpenAI API key" }),
    ).toBeDisabled();
    expect(claude.getByLabelText("Anthropic API key")).toBeDisabled();
    expect(claude.getByRole("button", { name: "Cancel" })).toBeDisabled();
    answer({ ...KEY, kind: "llm_key", name: "Anthropic API key" });
    await closed();
    expect(servicesApi.create).toHaveBeenCalledTimes(1);
  });

  it("Escape puts the line back and the keyboard on Add key, and Enter adds", async () => {
    ready();
    servicesApi.create.mockResolvedValue({
      ...KEY,
      kind: "llm_key",
      name: "OpenAI API key",
      app: "openai",
    });
    const { user, dialog } = await show();
    const panel = await openTab(user, "LLM key");
    const codex = within(panel.getByRole("region", { name: "OpenAI" }));
    await user.click(
      codex.getByRole("button", { name: "Add key, OpenAI API key" }),
    );
    await user.type(codex.getByLabelText("OpenAI API key"), "abc");
    await user.keyboard("{Escape}");
    expect(codex.queryByLabelText("OpenAI API key")).toBeNull();
    // The dialog itself stayed open, and the keyboard is back on the line.
    expect(dialog.getByRole("region", { name: "OpenAI" })).toBeInTheDocument();
    expect(
      codex.getByRole("button", { name: "Add key, OpenAI API key" }),
    ).toHaveFocus();
    await user.keyboard("{Enter}");
    // The line opens empty: what was typed went with it.
    expect(codex.getByLabelText("OpenAI API key")).toHaveValue("");
    await user.click(codex.getByRole("button", { name: "Cancel" }));
    expect(
      codex.getByRole("button", { name: "Add key, OpenAI API key" }),
    ).toHaveFocus();
    await user.click(
      codex.getByRole("button", { name: "Add key, OpenAI API key" }),
    );
    await user.type(
      codex.getByLabelText("OpenAI API key"),
      `${PLANTED}{Enter}`,
    );
    await closed();
    expect(servicesApi.create).toHaveBeenCalledTimes(1);
    expect(sent()?.[1]).toEqual({
      kind: "llm_key",
      value: PLANTED,
      provider: "openai",
    });
  });

  it("shows a refusal only on the tab that was refused", async () => {
    ready();
    servicesApi.create.mockRejectedValue(refusal(403));
    const { user } = await show();
    const panel = await openTab(user, "LLM key");
    const codex = within(panel.getByRole("region", { name: "OpenAI" }));
    await user.click(
      codex.getByRole("button", { name: "Add key, OpenAI API key" }),
    );
    await user.type(codex.getByLabelText("OpenAI API key"), PLANTED);
    await user.click(codex.getByRole("button", { name: "Add the key" }));
    expect(await panel.findByRole("alert")).toHaveTextContent(
      "You do not have permission to add to this vault.",
    );
    const other = await openTab(user, "API key");
    expect(other.queryByRole("alert")).not.toBeInTheDocument();
  });
});
