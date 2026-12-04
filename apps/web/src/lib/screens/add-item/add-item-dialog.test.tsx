// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { existsSync } from "node:fs";
import path from "node:path";
import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type {
  Item,
  ItemPermissions,
  NewKey,
  PermissionsWrite,
} from "@/lib/api/v2-items";
import type { Vault } from "@/lib/api/v2-vaults";

const hasPrivate = existsSync(
  path.resolve(import.meta.dirname, "../../../private"),
);

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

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

const itemsApi = vi.hoisted(() => ({
  create:
    vi.fn<
      (vaultId: string, key: NewKey, idempotencyKey: string) => Promise<Item>
    >(),
  get: vi.fn<(id: string) => Promise<Item>>(),
  permissions: vi.fn<(id: string) => Promise<ItemPermissions>>(),
  putPermissions:
    vi.fn<(id: string, write: PermissionsWrite) => Promise<ItemPermissions>>(),
}));
vi.mock("@/lib/api/v2-items", () => itemsApi);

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

const { AddItemDialog } = await import("./add-item-dialog");
const { V2ApiError } = await import("@/lib/api/v2-client");

// The vault picker's list scrolls its active row into view. jsdom has no
// layout, and no such method.
beforeAll(() => {
  Element.prototype.scrollIntoView = () => undefined;
});

const PLANTED = "sk_test_planted_0123456789";
const API_SENTENCE = "The vault already holds an item with this name.";

const vault = (id: string, name: string): Vault => ({
  id,
  name,
  slug: name.toLowerCase(),
  personal: false,
  agentCount: 2,
  itemCount: 3,
  lastUsedAt: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  members: [],
  memberCount: 0,
  logoUrl: null,
});

const KEY: Item = {
  id: "i7",
  vaultId: "v1",
  kind: "api_key",
  name: "Stripe test key",
  service: null,
  hosts: ["api.stripe.com"],
  state: "ready",
  permissionSummary: { item: "allow", allow: 0, ask: 0, never: 0 },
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

const Harness = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open it
      </button>
      <AddItemDialog
        vault={{ id: "v1", name: "Engineering", personal: false }}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
};

const show = async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={client}>
      <Harness />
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

/** Fills the API key form with a key that passes every rule. */
const fillApiKey = async (
  user: ReturnType<typeof userEvent.setup>,
  panel: ReturnType<typeof within>,
) => {
  await user.type(panel.getByLabelText("Name"), "Stripe test key");
  await user.type(panel.getByLabelText("API key or secret"), PLANTED);
  await user.type(panel.getByLabelText("API host"), "api.stripe.com");
};

const sent = (n = 0) => itemsApi.create.mock.calls[n];

/** The dialog closed itself (the harness's `setOpen(false)`) once an item was made. */
const closed = () =>
  waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

afterEach(() => {
  vaultsApi.pick.mockReset();
  appsApi.list.mockReset();
  for (const fn of Object.values(itemsApi)) fn.mockReset();
  keys.made = 0;
});

const ready = () => {
  appsApi.list.mockResolvedValue({ data: APPS, nextCursor: null });
  vaultsApi.pick.mockResolvedValue({
    data: [vault("v1", "Engineering"), vault("v2", "Staging")],
    nextCursor: null,
  });
  itemsApi.permissions.mockResolvedValue({ item: "allow", tools: [] });
};

describe("Add item: the dialog", () => {
  it("is named, starts on the vault it was opened from, and offers three kinds", async () => {
    ready();
    const { dialog } = await show();
    expect(screen.getByRole("dialog")).toHaveAccessibleName("Add to a vault");
    expect(
      dialog.getByRole("combobox", { name: "Add to a vault" }),
    ).toHaveTextContent("Engineering");
    expect(dialog.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Connected app",
      "API key",
      "LLM key",
    ]);
    expect(dialog.getByRole("tab", { name: "Connected app" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("adds to the vault picked in the title, not the one it opened from", async () => {
    ready();
    itemsApi.create.mockResolvedValue({ ...KEY, vaultId: "v2" });
    const { user, dialog } = await show();
    await user.click(dialog.getByRole("combobox", { name: "Add to a vault" }));
    await user.click(await screen.findByRole("option", { name: "Staging" }));
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add item" }));
    await waitFor(() => expect(itemsApi.create).toHaveBeenCalledTimes(1));
    expect(sent()?.[0]).toBe("v2");
    await closed();
  });
});

describe("Add item: the apps", () => {
  it("shows sixteen apps and a pager, and the request tile only on the last page", async () => {
    ready();
    const { user, dialog } = await show();
    // GitHub is a popular app: it leads, before the alphabetical rest.
    expect(await dialog.findByText("GitHub")).toBeInTheDocument();
    expect(dialog.getAllByRole("listitem")[0]).toHaveTextContent("GitHub");
    expect(dialog.getAllByRole("listitem")).toHaveLength(16);
    expect(dialog.getByText("1\u201316 of 19 apps")).toBeInTheDocument();
    expect(dialog.queryByText("Request an app")).not.toBeInTheDocument();
    expect(
      dialog.getByRole("button", { name: "Previous page of apps" }),
    ).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: "Next page of apps" }));
    expect(dialog.getByText("17\u201319 of 19 apps")).toBeInTheDocument();
    // Three apps and the request tile.
    expect(dialog.getAllByRole("listitem")).toHaveLength(4);
    expect(dialog.getByText("Request an app")).toBeInTheDocument();
    expect(
      dialog.getByRole("button", { name: "Next page of apps" }),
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
      name: "Find an app",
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
    await user.click(dialog.getByRole("button", { name: "Next page of apps" }));
    const search = dialog.getByRole("searchbox", { name: "Find an app" });
    await user.type(search, "postgre");
    expect(dialog.getByText("1\u20131 of 1 app")).toBeInTheDocument();
    expect(dialog.getByText("PostgreSQL")).toBeInTheDocument();
    expect(dialog.queryByText("App 01")).not.toBeInTheDocument();

    await user.clear(search);
    // The search was made on page 2. It starts over from the first page.
    expect(dialog.getByText("1\u201316 of 19 apps")).toBeInTheDocument();
    await user.type(search, "Zendesk");
    expect(dialog.getByText("No app matches. Request it:")).toBeInTheDocument();
    expect(dialog.getByText("No apps")).toBeInTheDocument();
    const request = dialog.getByRole("link", { name: /Request an app/ });
    const url = new URL(request.getAttribute("href") ?? "");
    expect(url.origin).toBe("https://github.com");
    expect(url.searchParams.get("title")).toBe("App request: Zendesk");
    expect(request).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("marks a database, and an app that needs setup is words, not a button", async () => {
    ready();
    const { user, dialog } = await show();
    // GitHub leads the first page (popular); PostgreSQL is on the second.
    await dialog.findByText("GitHub");
    expect(
      dialog.queryByRole("button", { name: /GitHub/ }),
    ).not.toBeInTheDocument();
    const github = dialog.getByText("GitHub").closest("li");
    await user.click(dialog.getByRole("button", { name: "Next page of apps" }));
    expect(
      dialog.getByRole("button", { name: /PostgreSQL.*Database/ }),
    ).toBeInTheDocument();
    // Said in words, not by its dim color alone.
    expect(github).toHaveTextContent("Needs setup");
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
      await dialog.findByText("Could not load the apps"),
    ).toBeInTheDocument();
    expect(appsApi.list).toHaveBeenCalledTimes(2);
    expect(dialog.getByText("req-7")).toBeInTheDocument();
    expect(dialog.queryByText(API_SENTENCE)).not.toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: /Try again/ }));
    expect(await dialog.findByText("App 01")).toBeInTheDocument();
  });

  it("Connect opens the window at once, and the step waits on it with no way back until it is done", async () => {
    ready();
    const win = fakeWindow();
    const opened = vi
      .spyOn(window, "open")
      .mockReturnValue(win as unknown as Window);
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
    expect(
      dialog.getByRole("button", { name: "Back to the apps" }),
    ).toBeDisabled();
    await user.click(dialog.getByRole("button", { name: "Show the window" }));
    expect(win.focus).toHaveBeenCalledTimes(1);
    expect(itemsApi.create).not.toHaveBeenCalled();

    // Once the window is closed, the way back is open again.
    win.closed = true;
    expect(
      await dialog.findByText(/The window was closed before/),
    ).toBeInTheDocument();
    await user.click(dialog.getByRole("button", { name: "Back to the apps" }));
    expect(dialog.getByText("App 01")).toBeInTheDocument();
    opened.mockRestore();
  });
});

/** A connect window that stays open until a test closes it. */
const fakeWindow = () => {
  const win = { closed: false, focus: vi.fn() };
  return win;
};

/** What today's connect window sends its opener on success. */
const connectedMessage = (provider: string, connectionId?: string) =>
  window.dispatchEvent(
    new MessageEvent("message", {
      origin: window.location.origin,
      data: { type: "app-connected", provider, connectionId },
    }),
  );

const APP_ITEM: Item = {
  id: "conn-9",
  vaultId: "v1",
  kind: "app",
  name: "App 02",
  service: "app-2",
  hosts: ["api.app2.example"],
  state: "ready",
  permissionSummary: { item: "ask", allow: 2, ask: 1, never: 0 },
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

describe("Add item: connecting an app", () => {
  it("opens today's connect window for the picked vault, then goes on to what agents may do", async () => {
    ready();
    const win = fakeWindow();
    const opened = vi
      .spyOn(window, "open")
      .mockReturnValue(win as unknown as Window);
    itemsApi.get.mockResolvedValue(APP_ITEM);
    const { user, dialog } = await show();
    await pickApp(user, dialog);

    expect(opened).toHaveBeenCalledTimes(1);
    const url = new URL(String(opened.mock.calls[0]?.[0]), "http://x");
    expect(url.pathname).toBe("/app-connect/app-2");
    expect(url.searchParams.get("workspaceId")).toBe("v1");
    expect(url.searchParams.get("orgId")).toBeNull();
    expect(
      dialog.getByText(/Finish in the window that opened/),
    ).toBeInTheDocument();
    // The dialog stays open while the window is.
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    connectedMessage("app-2", "conn-9");
    // The connection is checked, then the dialog closes: nothing more to do.
    await closed();
    expect(itemsApi.get).toHaveBeenCalledWith("conn-9");
    expect(itemsApi.create).not.toHaveBeenCalled();
    opened.mockRestore();
  });

  it("connects to the vault picked in the title, and a result in another vault is not taken", async () => {
    ready();
    const win = fakeWindow();
    const opened = vi
      .spyOn(window, "open")
      .mockReturnValue(win as unknown as Window);
    // The window answers with a connection that is not in Staging.
    itemsApi.get.mockResolvedValue(APP_ITEM);
    const { user, dialog } = await show();
    await user.click(dialog.getByRole("combobox", { name: "Add to a vault" }));
    await user.click(await screen.findByRole("option", { name: "Staging" }));
    await pickApp(user, dialog);
    const url = new URL(String(opened.mock.calls[0]?.[0]), "http://x");
    expect(url.searchParams.get("workspaceId")).toBe("v2");

    connectedMessage("app-2", "conn-9");
    expect(
      await dialog.findByText(
        "App 02 was not added to Staging. Try again from here.",
      ),
    ).toBeInTheDocument();
    // Not taken: the dialog stays open, with a way to try again.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Try again" })).toBeEnabled();
    opened.mockRestore();
  });

  it("a forged message is not taken: another origin, a key's id, or another app's item", async () => {
    ready();
    const win = fakeWindow();
    const opened = vi
      .spyOn(window, "open")
      .mockReturnValue(win as unknown as Window);
    const { user, dialog } = await show();
    await pickApp(user, dialog);

    // From another site: never read.
    window.dispatchEvent(
      new MessageEvent("message", {
        origin: "https://evil.example",
        data: { type: "app-connected", provider: "app-2", connectionId: "x" },
      }),
    );
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(itemsApi.get).not.toHaveBeenCalled();

    // From this site, naming the app picked, with the id of a key in the
    // picked vault whose service has the app's name: read, and not taken.
    itemsApi.get.mockResolvedValueOnce({
      ...KEY,
      vaultId: "v1",
      service: "app-2",
    });
    connectedMessage("app-2", KEY.id);
    expect(
      await dialog.findByText(
        "App 02 was not added to Engineering. Try again from here.",
      ),
    ).toBeInTheDocument();

    // The id of another app's connection in the picked vault: not taken.
    await user.click(dialog.getByRole("button", { name: "Try again" }));
    itemsApi.get.mockResolvedValueOnce({
      ...APP_ITEM,
      id: "conn-github",
      service: "github",
    });
    connectedMessage("app-2", "conn-github");
    expect(
      await dialog.findByText(
        "App 02 was not added to Engineering. Try again from here.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(itemsApi.get.mock.calls.map(([id]) => id)).toEqual([
      KEY.id,
      "conn-github",
    ]);
    opened.mockRestore();
  });

  it("a closed window leaves the dialog where it was, with Try again", async () => {
    ready();
    const win = fakeWindow();
    const opened = vi
      .spyOn(window, "open")
      .mockReturnValue(win as unknown as Window);
    const { user, dialog } = await show();
    await pickApp(user, dialog);
    win.closed = true;
    expect(
      await dialog.findByText(
        "The window was closed before App 02 was connected. Nothing was added.",
      ),
    ).toBeInTheDocument();
    expect(itemsApi.get).not.toHaveBeenCalled();
    expect(
      dialog.getByRole("heading", { name: "Connect App 02 to Engineering" }),
    ).toBeInTheDocument();
    win.closed = false;
    await user.click(dialog.getByRole("button", { name: "Try again" }));
    expect(opened).toHaveBeenCalledTimes(2);
    opened.mockRestore();
  });

  it("an account already in the vault is not taken for a new one", async () => {
    ready();
    const opened = vi
      .spyOn(window, "open")
      .mockReturnValue(fakeWindow() as unknown as Window);
    const { user, dialog } = await show();
    await pickApp(user, dialog);

    // The window names only a connection it created.
    connectedMessage("app-2");
    expect(
      await dialog.findByText(
        "This App 02 account was already in Engineering. It was updated, and nothing new was added.",
      ),
    ).toBeInTheDocument();
    expect(itemsApi.get).not.toHaveBeenCalled();
    expect(dialog.getByRole("button", { name: "Try again" })).toBeEnabled();
    opened.mockRestore();
  });

  it("a blocked window, a failed read, and another app's message each leave the dialog where it was", async () => {
    ready();
    const win = fakeWindow();
    const opened = vi.spyOn(window, "open").mockReturnValueOnce(null);
    itemsApi.get.mockRejectedValue(refusal(500));
    const { user, dialog } = await show();
    await pickApp(user, dialog);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(
      dialog.getByText(/The browser blocked the connect window/),
    ).toBeInTheDocument();
    expect(
      dialog.queryByText(/Finish in the window that opened/),
    ).not.toBeInTheDocument();
    // Blocked: nothing to wait on, so the way back is open.
    expect(
      dialog.getByRole("button", { name: "Back to the apps" }),
    ).toBeEnabled();

    opened.mockReturnValue(win as unknown as Window);
    await user.click(dialog.getByRole("button", { name: "Try again" }));
    // Another app's window is not this one's answer. A read it started
    // would be async, so give it time to start before looking.
    connectedMessage("app-3", "conn-1");
    await act(() => new Promise((done) => setTimeout(done, 50)));
    expect(itemsApi.get).not.toHaveBeenCalled();
    expect(dialog.getByRole("button", { name: /Connecting/ })).toBeDisabled();

    connectedMessage("app-2", "conn-9");
    expect(
      await dialog.findByText(
        "Could not connect App 02. Nothing was added to Engineering. Try again.",
      ),
    ).toBeInTheDocument();
    expect(dialog.queryByText(API_SENTENCE)).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Try again" })).toBeEnabled();
    opened.mockRestore();
  });
});

describe("Add item: an API key", () => {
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
    itemsApi.create.mockResolvedValue(KEY);
    await user.click(panel.getByRole("button", { name: "Add item" }));
    await waitFor(() => expect(itemsApi.create).toHaveBeenCalledTimes(1));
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
    await user.click(panel.getByRole("button", { name: "Add item" }));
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
    expect(itemsApi.create).not.toHaveBeenCalled();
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
    await user.click(panel.getByRole("button", { name: "Add item" }));
    expect(
      panel.getByText("Enter the host alone, without https://."),
    ).toBeInTheDocument();
    expect(itemsApi.create).not.toHaveBeenCalled();
  });

  it("sends the key once, then shows what agents may do, already filled in", async () => {
    ready();
    itemsApi.create.mockResolvedValue(KEY);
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
    await user.click(panel.getByRole("button", { name: "Add item" }));

    // Made: the dialog closes itself.
    await closed();
    expect(itemsApi.create).toHaveBeenCalledTimes(1);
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
    expect(itemsApi.permissions).not.toHaveBeenCalled();
    expect(itemsApi.putPermissions).not.toHaveBeenCalled();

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
    itemsApi.create.mockRejectedValueOnce(refusal(409));
    itemsApi.create.mockResolvedValue(KEY);
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add item" }));

    const alert = await panel.findByRole("alert");
    expect(alert).toHaveTextContent(/may already have an item with this name/);
    expect(alert).not.toHaveTextContent(API_SENTENCE);
    expect(alert).not.toHaveTextContent("req-7");
    expect(panel.getByLabelText("Name")).toHaveValue("Stripe test key");
    expect(panel.getByLabelText("API key or secret")).toHaveValue(PLANTED);

    // The same thing again is the same request: the API adds one item.
    await user.click(panel.getByRole("button", { name: "Add item" }));
    await closed();
    expect(itemsApi.create).toHaveBeenCalledTimes(2);
    expect([sent(0)?.[2], sent(1)?.[2]]).toEqual(["idem-1", "idem-1"]);
  });

  it("a changed form is a new request, and editing clears the last refusal", async () => {
    ready();
    itemsApi.create.mockRejectedValueOnce(refusal(409));
    itemsApi.create.mockResolvedValue({ ...KEY, name: "Stripe test key 2" });
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add item" }));
    await panel.findByRole("alert");
    await user.type(panel.getByLabelText("Name"), " 2");
    expect(panel.queryByRole("alert")).not.toBeInTheDocument();
    await user.click(panel.getByRole("button", { name: "Add item" }));
    await closed();
    expect(itemsApi.create).toHaveBeenCalledTimes(2);
    expect([sent(0)?.[2], sent(1)?.[2]]).toEqual(["idem-1", "idem-2"]);
  });

  it("a failure it cannot explain gives the request id, and never the API's sentence", async () => {
    ready();
    itemsApi.create.mockRejectedValue(refusal(500));
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add item" }));
    const alert = await panel.findByRole("alert");
    expect(alert).toHaveTextContent("Could not add the item.");
    expect(alert).toHaveTextContent("req-7");
    expect(alert).not.toHaveTextContent(API_SENTENCE);
  });

  it("does not close, and does not send twice, while the call runs", async () => {
    ready();
    let finish: (item: Item) => void = () => undefined;
    itemsApi.create.mockImplementation(
      () =>
        new Promise<Item>((resolve) => {
          finish = resolve;
        }),
    );
    const { user } = await show();
    const panel = await openTab(user, "API key");
    await fillApiKey(user, panel);
    await user.click(panel.getByRole("button", { name: "Add item" }));
    const adding = await panel.findByRole("button", { name: "Adding…" });
    expect(adding).toBeDisabled();
    expect(panel.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(itemsApi.create).toHaveBeenCalledTimes(1);
    finish(KEY);
    // Once the call answers, the dialog closes.
    await closed();
    expect(itemsApi.create).toHaveBeenCalledTimes(1);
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

describe("Add item: an LLM key", () => {
  it("lists each provider with its two methods, and adds a key from its own line", async () => {
    ready();
    itemsApi.create.mockResolvedValue({
      ...KEY,
      kind: "llm_key",
      name: "Anthropic API key",
      service: "anthropic",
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
    expect(panel.queryByRole("button", { name: "Add item" })).toBeNull();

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
    expect(itemsApi.create).toHaveBeenCalledTimes(1);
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
    let answer: (item: Item) => void = () => undefined;
    itemsApi.create.mockImplementation(
      () => new Promise<Item>((resolve) => (answer = resolve)),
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
    expect(itemsApi.create).toHaveBeenCalledTimes(1);
  });

  it("Escape puts the line back and the keyboard on Add key, and Enter adds", async () => {
    ready();
    itemsApi.create.mockResolvedValue({
      ...KEY,
      kind: "llm_key",
      name: "OpenAI API key",
      service: "openai",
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
    expect(itemsApi.create).toHaveBeenCalledTimes(1);
    expect(sent()?.[1]).toEqual({
      kind: "llm_key",
      value: PLANTED,
      provider: "openai",
    });
  });

  it("shows a refusal only on the tab that was refused", async () => {
    ready();
    itemsApi.create.mockRejectedValue(refusal(403));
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
