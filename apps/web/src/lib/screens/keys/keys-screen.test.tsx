// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { Identity } from "@/lib/api/v2-identities";
import type { CreatedKey, Key, NewKey } from "@/lib/api/v2-keys";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  list: vi.fn<(cursor?: string | null) => Promise<V2Page<Key>>>(),
  create: vi.fn<(key: NewKey) => Promise<CreatedKey>>(),
  revoke:
    vi.fn<
      (id: string, options: { revokeAuthKeys: boolean }) => Promise<void>
    >(),
  confirm: vi.fn<(password: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-keys", () => api);

const identitiesApi = vi.hoisted(() => ({
  listOwnComputers:
    vi.fn<(cursor?: string | null) => Promise<V2Page<Identity>>>(),
  change:
    vi.fn<(id: string, change: { paused?: boolean }) => Promise<Identity>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-identities", () => identitiesApi);

const { KeysScreen } = await import("./keys-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");
const { aComputer } =
  await import("@/lib/screens/identities/identity-fixtures");

// Built from parts: a scanner reads the shape, not the word "planted".
const PLANTED = ["oc", "key", "planted0123", "planted0123456789"].join("_");
const PASSWORD = "planted-password-0123456789";
const DRAFT_KEY = "onecli:new-api-key-draft";

const key = (n: number, over: Partial<Key> = {}): Key => ({
  id: `k${n}`,
  name: `Key ${n}`,
  permissions: ["manage"],
  createdVia: "dashboard",
  agentKind: null,
  createdAt: "2026-11-01T10:00:00.000Z",
  expiresAt: "2099-01-01T00:00:00.000Z",
  lastUsedAt: null,
  authKeyCount: 0,
  ...over,
});

const page = <T,>(data: T[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const refusal = (status: number, issue?: string) =>
  new V2ApiError({
    status,
    code: null,
    message: "the API's own words",
    details: issue ? [{ field: "", issue, message: "m" }] : [],
    requestId: "req-7",
  });

const signInAgain = vi.fn<() => void>();

const show = (canCheckPassword = true) => {
  // The hook's own rule stays: one more try after a server error, with no
  // wait between the two in a test.
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <KeysScreen
        orgId="o1"
        canCheckPassword={canCheckPassword}
        onSignInAgain={signInAgain}
      />
    </QueryClientProvider>,
  );
  return { client, ...view };
};

/** Everything the client holds, queries and mutations, as one text. */
const held = (client: QueryClient): string =>
  JSON.stringify({
    queries: client
      .getQueryCache()
      .getAll()
      .map((query) => ({ key: query.queryKey, state: query.state })),
    mutations: client
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
  });

/** The value, or a failed test when there is none. */
const found = <T,>(value: T | null | undefined): T => {
  if (value === null || value === undefined)
    throw new Error("The element is not on screen");
  return value;
};

const rowNames = () =>
  screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[0]?.textContent);

const openNewKey = async () => {
  await userEvent.click(
    found(screen.getAllByRole("button", { name: "New key" })[0]),
  );
  return screen.findByRole("dialog");
};

const typeName = async (name: string) =>
  userEvent.type(screen.getByLabelText("Name"), name);

const createKey = async () =>
  userEvent.click(screen.getByRole("button", { name: "Create key" }));

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

// The API client is mocked whole, so the screen has no reason to reach the
// network. Any request it makes on its own (the gateway's cache, say) lands
// here.
const network = vi.fn<typeof fetch>();

beforeEach(() => {
  // No computer, unless a test signs one in.
  identitiesApi.listOwnComputers.mockResolvedValue(page([]));
  network.mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", network);
});

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  for (const fn of Object.values(identitiesApi)) fn.mockReset();
  network.mockReset();
  vi.unstubAllGlobals();
  signInAgain.mockReset();
  vi.mocked(toast.success).mockClear();
  window.sessionStorage.clear();
});

describe("the API keys screen: reading", () => {
  it("shows three skeleton rows, then each key with what the API returned", async () => {
    api.list.mockResolvedValue(
      page([
        key(1, { permissions: ["manage", "approve"], lastUsedAt: null }),
        key(2, { expiresAt: null, createdVia: "cli_login" }),
      ]),
    );
    show();
    expect(screen.getByText("Loading your API keys")).toBeInTheDocument();
    expect(screen.getAllByRole("row")).toHaveLength(4);
    expect(await screen.findByText("Key 1")).toBeInTheDocument();
    expect(screen.queryByText("Loading your API keys")).toBeNull();
    expect(
      screen.getAllByRole("columnheader").map((th) => th.textContent),
    ).toEqual([
      "Name",
      "Permissions",
      "Created",
      "Last used",
      "Expires",
      "Actions",
    ]);
    const first = within(found(screen.getAllByRole("row")[1]));
    expect(first.getByText("Manage")).toBeInTheDocument();
    expect(first.getByText("Approve")).toBeInTheDocument();
    expect(first.getByText("Never")).toBeInTheDocument();
    const second = within(found(screen.getAllByRole("row")[2]));
    expect(second.queryByText("Approve")).toBeNull();
    expect(second.getByText("No expiry")).toBeInTheDocument();
    expect(second.getByText("Made by onecli login")).toBeInTheDocument();
    expect(
      screen.getByText(/A key is shown once, when it is made/),
    ).toBeInTheDocument();
  });

  it("says a key made before keys had names is one, in words", async () => {
    api.list.mockResolvedValue(
      page([key(1, { createdVia: "migrated", expiresAt: null })]),
    );
    show();
    expect(
      await screen.findByText("Made before keys had names"),
    ).toBeInTheDocument();
  });

  it("marks an expired key with the word, and still offers Revoke", async () => {
    api.list.mockResolvedValue(
      page([key(1, { expiresAt: "2020-01-01T00:00:00.000Z" })]),
    );
    show();
    const row = within(found((await screen.findByText("Key 1")).closest("tr")));
    expect(row.getByText("Expired")).toBeInTheDocument();
    expect(row.getByRole("button", { name: "Revoke Key 1" })).toBeEnabled();
  });

  it("with no key: says so, and offers New key", async () => {
    api.list.mockResolvedValue(page([]));
    show();
    expect(await screen.findByText("No API keys yet")).toBeInTheDocument();
    expect(
      screen.getByText("Make one to call OneCLI from a script or CI."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getAllByRole("button", { name: "New key" })).toHaveLength(2);
  });

  it("on a failed read: the error with its request id, and Try again reads again", async () => {
    // Twice: the read asks once more after a server error before it gives up.
    api.list.mockRejectedValueOnce(refusal(500));
    api.list.mockRejectedValueOnce(refusal(500));
    api.list.mockResolvedValue(page([key(1)]));
    show();
    expect(
      await screen.findByText("Could not load your API keys"),
    ).toBeInTheDocument();
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(screen.getByText("req-7")).toBeInTheDocument();
    expect(screen.queryByText("the API's own words")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Key 1")).toBeInTheDocument();
    expect(screen.queryByText("Could not load your API keys")).toBeNull();
  });

  it("Show more adds the next page under the rows already shown", async () => {
    api.list.mockImplementation(async (cursor) =>
      cursor === "c2" ? page([key(2)]) : page([key(1)], "c2"),
    );
    show();
    await screen.findByText("Key 1");
    await userEvent.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Key 2");
    expect(rowNames()).toEqual(["Key 1", "Key 2"]);
    expect(api.list).toHaveBeenLastCalledWith("c2");
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });
});

describe("the API keys screen: making a key", () => {
  it("opens with an empty name, Manage on, Approve off and 90 days, and Create key off", async () => {
    api.list.mockResolvedValue(page([]));
    show();
    const dialog = within(await openNewKey());
    expect(dialog.getByRole("heading", { name: "New API key" })).toBeVisible();
    expect(dialog.getByLabelText("Name")).toHaveValue("");
    expect(dialog.getByRole("checkbox", { name: "Manage" })).toBeChecked();
    expect(dialog.getByRole("checkbox", { name: "Approve" })).not.toBeChecked();
    expect(dialog.getByRole("combobox", { name: "Expires" })).toHaveTextContent(
      "90 days",
    );
    expect(dialog.getByRole("button", { name: "Create key" })).toBeDisabled();
  });

  it("sends the trimmed name, the ticked permissions and the days", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockResolvedValue({ ...key(1), key: PLANTED });
    show();
    await openNewKey();
    await typeName("  CI deploy script  ");
    await userEvent.click(screen.getByRole("checkbox", { name: "Approve" }));
    await createKey();
    await screen.findByRole("heading", { name: "Copy your key now" });
    expect(api.create.mock.calls).toEqual([
      [
        {
          name: "CI deploy script",
          permissions: ["manage", "approve"],
          expiresInDays: 90,
        },
      ],
    ]);
  });

  it("sends null for No expiry", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockResolvedValue({ ...key(1), key: PLANTED });
    show();
    await openNewKey();
    await typeName("n");
    await userEvent.click(screen.getByRole("combobox", { name: "Expires" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "No expiry" }),
    );
    await createKey();
    await screen.findByRole("heading", { name: "Copy your key now" });
    expect(api.create.mock.calls[0]?.[0].expiresInDays).toBeNull();
  });

  it("will not send a key with no permission ticked", async () => {
    api.list.mockResolvedValue(page([]));
    show();
    await openNewKey();
    await typeName("n");
    await userEvent.click(screen.getByRole("checkbox", { name: "Manage" }));
    expect(screen.getByText("Pick at least one.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create key" })).toBeDisabled();
    expect(api.create).not.toHaveBeenCalled();
  });

  it("shows the key once, in a read-only field, with Copy and Done", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockResolvedValue({ ...key(1), key: PLANTED });
    show();
    await openNewKey();
    await typeName("Key 1");
    await createKey();
    const field = await screen.findByLabelText("Your new API key");
    expect(field).toHaveValue(PLANTED);
    expect(field).toHaveAttribute("readonly");
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Done" })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  // The no-value test of the screen: while the key is on screen it is in
  // the dialog's field and nowhere else, and after Done it is nowhere.
  it("keeps the key out of the cache, the URL and storage, and drops it on Done", async () => {
    api.list.mockResolvedValue(page([key(1)]));
    api.create.mockResolvedValue({ ...key(1), key: PLANTED });
    const { client } = show();
    await screen.findByText("Key 1");
    const before = window.location.href;
    await openNewKey();
    await typeName("Key 1");
    await createKey();
    await screen.findByLabelText("Your new API key");
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));

    expect(held(client)).not.toContain(PLANTED);
    expect(window.location.href).toBe(before);
    expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(PLANTED);
    expect(JSON.stringify({ ...window.localStorage })).not.toContain(PLANTED);
    expect(vi.mocked(toast.success).mock.calls.flat().join(" ")).not.toContain(
      PLANTED,
    );

    await userEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.innerHTML).not.toContain(PLANTED);
    expect(held(client)).not.toContain(PLANTED);

    // Opening again starts over: no key, and an empty name.
    await openNewKey();
    expect(document.body.innerHTML).not.toContain(PLANTED);
    expect(screen.queryByLabelText("Your new API key")).toBeNull();
    expect(screen.getByLabelText("Name")).toHaveValue("");
  });

  it("drops the key when the dialog is closed with Escape", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockResolvedValue({ ...key(1), key: PLANTED });
    show();
    await openNewKey();
    await typeName("Key 1");
    await createKey();
    await screen.findByLabelText("Your new API key");
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(document.body.innerHTML).not.toContain(PLANTED);
    await openNewKey();
    expect(document.body.innerHTML).not.toContain(PLANTED);
  });

  it("a name already in use: said under Name, the values kept, in our words", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockRejectedValue(refusal(409));
    show();
    await openNewKey();
    await typeName("CI deploy script");
    await userEvent.click(screen.getByRole("checkbox", { name: "Approve" }));
    await createKey();
    expect(
      await screen.findByText("You already have a key with this name."),
    ).toBeInTheDocument();
    expect(screen.queryByText("the API's own words")).toBeNull();
    const name = screen.getByLabelText("Name");
    expect(name).toHaveValue("CI deploy script");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("checkbox", { name: "Approve" })).toBeChecked();
    // Typing again clears the refusal.
    await userEvent.type(name, " 2");
    expect(
      screen.queryByText("You already have a key with this name."),
    ).toBeNull();
  });

  it("a server that cannot make keys: said plainly, with the request id", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockRejectedValue(refusal(503));
    show();
    await openNewKey();
    await typeName("n");
    await createKey();
    expect(
      await screen.findByText(/This server is not set up to make keys/),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
  });
});

describe("the API keys screen: confirm it's you", () => {
  it("asks for the password, then makes the key with the values typed before", async () => {
    api.list.mockResolvedValue(page([]));
    api.create
      .mockRejectedValueOnce(refusal(403, "reauthentication_required"))
      .mockResolvedValue({ ...key(1), key: PLANTED });
    api.confirm.mockResolvedValue(undefined);
    show();
    await openNewKey();
    await typeName("CI deploy script");
    await userEvent.click(screen.getByRole("checkbox", { name: "Approve" }));
    await createKey();
    expect(
      await screen.findByRole("heading", { name: "Confirm it's you" }),
    ).toBeVisible();
    await userEvent.type(screen.getByLabelText("Your password"), PASSWORD);
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByLabelText("Your new API key")).toHaveValue(
      PLANTED,
    );
    expect(api.confirm.mock.calls).toEqual([[PASSWORD]]);
    expect(api.create).toHaveBeenCalledTimes(2);
    expect(api.create.mock.calls[1]).toEqual([
      {
        name: "CI deploy script",
        permissions: ["manage", "approve"],
        expiresInDays: 90,
      },
    ]);
  });

  it("Back returns to the fields with their values", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockRejectedValue(refusal(403, "reauthentication_required"));
    show();
    await openNewKey();
    await typeName("CI deploy script");
    await createKey();
    await screen.findByRole("heading", { name: "Confirm it's you" });
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByLabelText("Name")).toHaveValue("CI deploy script");
  });

  it("a wrong password: said under the field, the field emptied, no key made", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockRejectedValue(refusal(403, "reauthentication_required"));
    api.confirm.mockRejectedValue(refusal(403, "wrong_password"));
    const { client } = show();
    await openNewKey();
    await typeName("n");
    await createKey();
    await userEvent.type(
      await screen.findByLabelText("Your password"),
      PASSWORD,
    );
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(
      await screen.findByText("That password is not right."),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Your password")).toHaveValue("");
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(document.body.innerHTML).not.toContain(PASSWORD);
    // The password is the failed call's variable until the next try, and
    // must be gone once the dialog is.
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(held(client)).not.toContain(PASSWORD));
  });

  it("an account with no password on a server that checks one: Sign in again keeps the draft and signs out", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockRejectedValue(refusal(403, "reauthentication_required"));
    api.confirm.mockRejectedValue(refusal(403, "reauthentication_required"));
    show();
    await openNewKey();
    await typeName("n");
    await createKey();
    await userEvent.type(await screen.findByLabelText("Your password"), "x");
    await userEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Sign in again" }),
    );
    expect(screen.queryByLabelText("Your password")).toBeNull();
    expect(signInAgain).toHaveBeenCalledTimes(1);
    expect(
      JSON.parse(window.sessionStorage.getItem(DRAFT_KEY) ?? "null"),
    ).toMatchObject({ orgId: "o1", name: "n" });
  });

  it("a sign-in with no password to check: no field, Sign in again keeps the draft and signs out", async () => {
    api.list.mockResolvedValue(page([]));
    api.create.mockRejectedValue(refusal(403, "reauthentication_required"));
    show(false);
    await openNewKey();
    await typeName("CI deploy script");
    await userEvent.click(screen.getByRole("checkbox", { name: "Approve" }));
    await createKey();
    await screen.findByRole("heading", { name: "Confirm it's you" });
    expect(screen.queryByLabelText("Your password")).toBeNull();
    expect(window.sessionStorage.getItem(DRAFT_KEY)).toBeNull();
    await userEvent.click(
      screen.getByRole("button", { name: "Sign in again" }),
    );
    expect(signInAgain).toHaveBeenCalledTimes(1);
    expect(api.confirm).not.toHaveBeenCalled();
    expect(
      JSON.parse(window.sessionStorage.getItem(DRAFT_KEY) ?? "null"),
    ).toEqual({
      orgId: "o1",
      name: "CI deploy script",
      permissions: ["manage", "approve"],
      expiry: "90",
    });
  });

  it("back from signing in: the dialog opens by itself with the values kept, once", async () => {
    window.sessionStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({
        orgId: "o1",
        name: "CI deploy script",
        permissions: ["manage", "approve"],
        expiry: "365",
      }),
    );
    api.list.mockResolvedValue(page([]));
    show(false);
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByLabelText("Name")).toHaveValue("CI deploy script");
    expect(dialog.getByRole("checkbox", { name: "Approve" })).toBeChecked();
    expect(dialog.getByRole("combobox", { name: "Expires" })).toHaveTextContent(
      "One year",
    );
    expect(window.sessionStorage.getItem(DRAFT_KEY)).toBeNull();
  });

  it("a draft kept in another organization does not open here", async () => {
    window.sessionStorage.setItem(
      DRAFT_KEY,
      JSON.stringify({
        orgId: "o2",
        name: "Other org key",
        permissions: ["manage"],
        expiry: "30",
      }),
    );
    api.list.mockResolvedValue(page([]));
    show(false);
    await screen.findByText("No API keys yet");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.innerHTML).not.toContain("Other org key");
  });
});

describe("the API keys screen: revoking", () => {
  it("sends nothing until the person confirms in the dialog", async () => {
    api.list.mockResolvedValue(page([key(1)]));
    // A call that never answers: were one sent on opening, the dialog
    // would stay open and the count below would say so.
    api.revoke.mockReturnValue(new Promise(() => undefined));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Revoke Key 1" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(api.revoke).not.toHaveBeenCalled();
    expect(
      dialog.getByRole("heading", { name: "Revoke \u201cKey 1\u201d?" }),
    ).toBeVisible();
    expect(
      dialog.getByText(
        "Anything using this key stops working at once, and the agent sessions it started end. This cannot be undone.",
      ),
    ).toBeInTheDocument();
    expect(api.revoke).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.revoke).not.toHaveBeenCalled();
  });

  it("revokes that key by its id, says so and reads the list again, without telling the gateway", async () => {
    api.list
      .mockResolvedValueOnce(page([key(1), key(2)]))
      .mockResolvedValue(page([key(1)]));
    api.revoke.mockResolvedValue(undefined);
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Revoke Key 2" }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Revoke key" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.revoke.mock.calls).toEqual([["k2", { revokeAuthKeys: true }]]);
    expect(toast.success).toHaveBeenCalledWith("Key revoked");
    await waitFor(() => expect(rowNames()).toEqual(["Key 1"]));
    expect(network).not.toHaveBeenCalled();
  });

  it("a refused revoke stays open and says the key still works", async () => {
    api.list.mockResolvedValue(page([key(1)]));
    api.revoke.mockRejectedValue(refusal(500));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Revoke Key 1" }),
    );
    await userEvent.click(
      await screen.findByRole("button", { name: "Revoke key" }),
    );
    expect(
      await screen.findByText(
        "Could not revoke the key. It still works. Try again.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("the API keys screen: a key that made auth keys", () => {
  const revokeDialog = async (made: Key) => {
    api.list.mockResolvedValue(page([made]));
    api.revoke.mockResolvedValue(undefined);
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: `Revoke ${made.name}` }),
    );
    return within(await screen.findByRole("alertdialog"));
  };

  it("offers to revoke them too, ticked, and sends that", async () => {
    const dialog = await revokeDialog(key(1, { authKeyCount: 2 }));
    expect(
      dialog.getByRole("checkbox", {
        name: "Also revoke the auth keys it made",
      }),
    ).toBeChecked();
    // It says what the box does not do: no session ends with an auth key.
    expect(
      dialog.getByText(
        "This key made 2 auth keys for identities. Left on, they keep starting agent sessions. The agent sessions they already started keep running either way: end those on the identity's page.",
      ),
    ).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Revoke key" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.revoke.mock.calls).toEqual([["k1", { revokeAuthKeys: true }]]);
  });

  it("leaves them working when the person unticks the box", async () => {
    const dialog = await revokeDialog(key(1, { authKeyCount: 1 }));
    expect(
      dialog.getByText(
        "This key made 1 auth key for identities. Left on, it keeps starting agent sessions. The agent sessions it already started keep running either way: end those on the identity's page.",
      ),
    ).toBeInTheDocument();
    await userEvent.click(
      dialog.getByRole("checkbox", {
        name: "Also revoke the auth keys it made",
      }),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Revoke key" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.revoke.mock.calls).toEqual([["k1", { revokeAuthKeys: false }]]);
  });

  it("has no box for a key that made none", async () => {
    const dialog = await revokeDialog(key(1));
    expect(dialog.queryByRole("checkbox")).toBeNull();
  });

  // The count is from when the list loaded: a leaked key may have made
  // auth keys since, and those must go with it.
  it("still revokes what it made when the list counted none", async () => {
    const dialog = await revokeDialog(key(1, { authKeyCount: 0 }));
    await userEvent.click(dialog.getByRole("button", { name: "Revoke key" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.revoke.mock.calls).toEqual([["k1", { revokeAuthKeys: true }]]);
  });
});

describe("the API keys screen: the use permission is gone", () => {
  it("offers Manage and Approve, and nothing called Use", async () => {
    api.list.mockResolvedValue(page([key(1)]));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "New key" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getAllByRole("checkbox").map((box) => box.getAttribute("id")),
    ).toHaveLength(2);
    expect(dialog.queryByRole("checkbox", { name: "Use" })).toBeNull();
  });
});

describe("the API keys screen: your computers", () => {
  const computersSection = () =>
    within(found(screen.getByRole("region", { name: "Your computers" })));

  it("draws no section while the person has no computer", async () => {
    api.list.mockResolvedValue(page([key(1)]));
    show();
    await waitFor(() => expect(rowNames()).toEqual(["Key 1"]));
    await waitFor(() =>
      expect(identitiesApi.listOwnComputers).toHaveBeenCalled(),
    );
    expect(
      screen.queryByRole("heading", { name: "Your computers" }),
    ).toBeNull();
  });

  it("lists the person's own computers, with no column naming a person", async () => {
    api.list.mockResolvedValue(page([]));
    identitiesApi.listOwnComputers.mockResolvedValue(
      page([
        aComputer(),
        aComputer({ id: "cmp2", name: "Work", paused: true }),
      ]),
    );
    show();
    const section = computersSection;
    await screen.findByRole("heading", { name: "Your computers" });
    expect(section().getByText("dana-mbp")).toBeVisible();
    expect(section().getByText("Paused")).toBeVisible();
    expect(
      section().queryByRole("columnheader", { name: "Person" }),
    ).toBeNull();
    expect(section().queryByText("Dana Levi")).toBeNull();
  });

  it("removes a computer after asking, through the identity's own address", async () => {
    api.list.mockResolvedValue(page([]));
    identitiesApi.listOwnComputers
      .mockResolvedValueOnce(page([aComputer()]))
      .mockResolvedValue(page([]));
    identitiesApi.remove.mockResolvedValue(undefined);
    show();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "More actions for dana-mbp",
      }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Remove" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByRole("heading", { name: "Remove dana-mbp?" }),
    ).toBeVisible();
    expect(identitiesApi.remove).not.toHaveBeenCalled();
    await userEvent.click(
      dialog.getByRole("button", { name: "Remove computer" }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(identitiesApi.remove.mock.calls).toEqual([["cmp1"]]);
    expect(toast.success).toHaveBeenCalledWith("Computer removed");
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Your computers" }),
      ).toBeNull(),
    );
  });

  it("pauses after asking, and turns on at once", async () => {
    api.list.mockResolvedValue(page([]));
    identitiesApi.listOwnComputers
      .mockResolvedValueOnce(page([aComputer()]))
      .mockResolvedValue(page([aComputer({ paused: true })]));
    identitiesApi.change.mockImplementation(async (_, change) =>
      aComputer({ paused: change.paused }),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", {
        name: "More actions for dana-mbp",
      }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Pause" }),
    );
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Pause",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(identitiesApi.change.mock.calls).toEqual([
      ["cmp1", { paused: true }],
    ]);
    expect(await computersSection().findByText("Paused")).toBeVisible();

    await userEvent.click(
      screen.getByRole("button", { name: "More actions for dana-mbp" }),
    );
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Turn on" }),
    );
    await waitFor(() =>
      expect(identitiesApi.change.mock.calls[1]).toEqual([
        "cmp1",
        { paused: false },
      ]),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  // Each row waits for its own answer: the first keeps its spinner while
  // the second runs, so neither can be sent twice.
  it("turns on two computers at once, each waiting for its own answer", async () => {
    api.list.mockResolvedValue(page([]));
    identitiesApi.listOwnComputers.mockResolvedValue(
      page([
        aComputer({ paused: true }),
        aComputer({ id: "cmp2", name: "work-laptop", paused: true }),
      ]),
    );
    identitiesApi.change.mockReturnValue(new Promise(() => {}));
    show();
    for (const name of ["dana-mbp", "work-laptop"]) {
      await userEvent.click(
        await screen.findByRole("button", { name: `More actions for ${name}` }),
      );
      await userEvent.click(
        await screen.findByRole("menuitem", { name: "Turn on" }),
      );
    }
    await waitFor(() =>
      expect(identitiesApi.change.mock.calls).toEqual([
        ["cmp1", { paused: false }],
        ["cmp2", { paused: false }],
      ]),
    );
    for (const name of ["dana-mbp", "work-laptop"]) {
      expect(
        screen.getByRole("button", { name: `More actions for ${name}` }),
      ).toBeDisabled();
    }
  });

  it("has no menu on a computer the API says the person cannot change", async () => {
    api.list.mockResolvedValue(page([]));
    identitiesApi.listOwnComputers.mockResolvedValue(
      page([aComputer({ canChange: false })]),
    );
    show();
    await screen.findByRole("heading", { name: "Your computers" });
    expect(screen.queryByRole("button", { name: /More actions/ })).toBeNull();
  });
});
