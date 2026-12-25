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
import type {
  OrgApp,
  OrgAppField,
  OrgAppFields,
  OrgAppSummary,
} from "@/lib/api/v2-org-apps";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const api = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<OrgAppSummary>>>(),
  read: vi.fn<(provider: string) => Promise<OrgApp>>(),
  save: vi.fn<(provider: string, fields: OrgAppFields) => Promise<OrgApp>>(),
  remove: vi.fn<(provider: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-org-apps", () => api);

const { OrgAppScreen } = await import("./org-app-screen");
const { OrgAppsScreen } = await import("./org-apps-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const PLANTED = "planted-client-secret-0123456789";
const ORIGIN = "https://api.example.test";

const field = (
  name: string,
  label: string,
  over: Partial<OrgAppField> = {},
): OrgAppField => ({
  name,
  label,
  description: null,
  placeholder: null,
  isSecret: false,
  options: null,
  defaultValue: null,
  isOptional: false,
  ...over,
});

const OAUTH_FIELDS = [
  field("clientId", "Client ID"),
  field("clientSecret", "Client secret", { isSecret: true }),
];

const summary = (
  provider: string,
  name: string,
  over: Partial<OrgAppSummary> = {},
): OrgAppSummary => ({
  provider,
  name,
  icon: `/icons/${provider}.svg`,
  darkIcon: null,
  group: null,
  hint: null,
  fields: OAUTH_FIELDS,
  configured: false,
  enabled: false,
  hasClientSecret: false,
  serverApp: true,
  ...over,
});

const GITHUB = summary("github", "GitHub");

/** Nothing saved for the app, and no account connected. */
const unsaved = (provider: string, over: Partial<OrgApp> = {}): OrgApp => ({
  provider,
  configured: false,
  enabled: false,
  settings: {},
  hasClientSecret: false,
  dependents: { orgConnections: 0, vaultConnections: 0 },
  ...over,
});

/** The organization's own OAuth app, saved, on, with its secret. */
const saved = (provider: string, over: Partial<OrgApp> = {}): OrgApp =>
  unsaved(provider, {
    configured: true,
    enabled: true,
    settings: { clientId: "Iv1.abc" },
    hasClientSecret: true,
    ...over,
  });

const page = (data: OrgAppSummary[]) => ({ data, nextCursor: null });

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "the API's own words",
    details: [],
    requestId: "req-7",
  });

const client = () =>
  // The hooks' own rule stays: one more try after a server error, with no
  // wait between the two in a test.
  new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });

const showList = () => {
  const queryClient = client();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <OrgAppsScreen orgId="o1" />
    </QueryClientProvider>,
  );
  return { queryClient, ...view };
};

const showApp = (provider = "github") => {
  const queryClient = client();
  const view = render(
    <QueryClientProvider client={queryClient}>
      <OrgAppScreen orgId="o1" provider={provider} apiOrigin={ORIGIN} />
    </QueryClientProvider>,
  );
  return { queryClient, ...view };
};

/** Everything the client holds, queries and mutations, as one text. */
const held = (queryClient: QueryClient): string =>
  JSON.stringify({
    queries: queryClient
      .getQueryCache()
      .getAll()
      .map((query) => ({ key: query.queryKey, state: query.state })),
    mutations: queryClient
      .getMutationCache()
      .getAll()
      .map((mutation) => mutation.state),
  });

/** Every value an input on screen holds, as one text. */
const fieldValues = (): string =>
  Array.from(document.querySelectorAll("input, textarea"))
    .map((input) => input.getAttribute("value") ?? "")
    .concat(
      Array.from(document.querySelectorAll("input")).map(
        (input) => input.value,
      ),
    )
    .join("\n");

const clientId = () => screen.getByLabelText("Client ID");
const clientSecret = () => screen.getByLabelText("Client secret");
const saveButton = () => screen.getByRole("button", { name: "Save" });

/** The app's page, once its card is drawn. */
const openApp = async (provider = "github") => {
  const view = showApp(provider);
  await screen.findByRole("heading", { name: "Your own OAuth app" });
  return view;
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

// The API client is mocked whole, so the screen has no reason to reach the
// network. Any request it makes on its own (the gateway's cache, say) lands
// here.
const network = vi.fn<typeof fetch>();

beforeEach(() => {
  network.mockResolvedValue(new Response("{}"));
  vi.stubGlobal("fetch", network);
});

afterEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  network.mockReset();
  vi.unstubAllGlobals();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("the apps list", () => {
  it("shows skeleton rows, then each app with whose OAuth app it uses", async () => {
    api.list.mockResolvedValue(
      page([
        GITHUB,
        summary("slack", "Slack", {
          configured: true,
          enabled: true,
          hasClientSecret: true,
        }),
        summary("zendesk", "Zendesk", { serverApp: false }),
        summary("jira", "Jira", {
          configured: true,
          enabled: false,
          hasClientSecret: true,
        }),
      ]),
    );
    showList();
    expect(screen.getByText("Loading the apps")).toBeInTheDocument();
    const nav = within(await screen.findByRole("navigation", { name: "Apps" }));
    expect(screen.queryByText("Loading the apps")).toBeNull();
    expect(nav.getAllByRole("link")).toHaveLength(4);
    expect(nav.getByRole("link", { name: /GitHub/ })).toHaveTextContent(
      "OneCLI's app",
    );
    expect(nav.getByRole("link", { name: /Slack/ })).toHaveTextContent(
      "Your own app",
    );
    expect(nav.getByRole("link", { name: /Zendesk/ })).toHaveTextContent(
      "Needs setup",
    );
    expect(nav.getByRole("link", { name: /Jira/ })).toHaveTextContent(
      "Your own app, turned off",
    );
  });

  it("links each app to its own page in this organization, its id encoded", async () => {
    api.list.mockResolvedValue(
      page([GITHUB, summary("a/b", "Odd"), summary("slack", "Slack")]),
    );
    showList();
    const nav = within(await screen.findByRole("navigation", { name: "Apps" }));
    expect(nav.getByRole("link", { name: /GitHub/ })).toHaveAttribute(
      "href",
      "/o/o1/settings/apps/github",
    );
    expect(nav.getByRole("link", { name: /Odd/ })).toHaveAttribute(
      "href",
      "/o/o1/settings/apps/a%2Fb",
    );
  });

  it("says when an app shares one OAuth app with its group", async () => {
    api.list.mockResolvedValue(
      page([
        summary("gmail", "Gmail", { group: { id: "google", name: "Google" } }),
        GITHUB,
      ]),
    );
    showList();
    const nav = within(await screen.findByRole("navigation", { name: "Apps" }));
    expect(nav.getByRole("link", { name: /Gmail/ })).toHaveTextContent(
      "Shares one OAuth app with the other Google apps",
    );
    expect(nav.getByRole("link", { name: /GitHub/ })).not.toHaveTextContent(
      "Shares",
    );
  });

  // On a phone the line is longer than the row: it wraps, never cut off.
  it("wraps the shared OAuth app line instead of cutting it off", async () => {
    api.list.mockResolvedValue(
      page([
        summary("gmail", "Gmail", { group: { id: "google", name: "Google" } }),
      ]),
    );
    showList();
    const line = await screen.findByText(
      "Shares one OAuth app with the other Google apps",
    );
    expect(line).not.toHaveClass("truncate");
    expect(line).toHaveClass("break-words");
  });

  it("says so when no app takes an OAuth app", async () => {
    api.list.mockResolvedValue(page([]));
    showList();
    expect(
      await screen.findByText("No app here takes an OAuth app of your own."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("navigation", { name: "Apps" })).toBeNull();
  });

  it("a failed read says so, with the request id, and reads again on Try again", async () => {
    api.list
      .mockRejectedValueOnce(refusal(500))
      .mockRejectedValueOnce(refusal(500))
      .mockResolvedValue(page([GITHUB]));
    showList();
    expect(
      await screen.findByText("Could not load the apps"),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    expect(screen.queryByText("the API's own words")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("link", { name: /GitHub/ })).toBeVisible();
  });

  // Who may read the list is the API's answer. A person it refuses gets
  // the picture of a page that is not there, and no app.
  it.each([403, 404])(
    "a person the API refuses (%i) sees the not found picture",
    async (status) => {
      api.list.mockRejectedValue(refusal(status));
      showList();
      expect(
        await screen.findByRole("heading", { name: "Not found" }),
      ).toBeInTheDocument();
      expect(screen.queryByRole("heading", { name: "Apps" })).toBeNull();
      expect(screen.queryByRole("navigation", { name: "Apps" })).toBeNull();
      expect(api.list).toHaveBeenCalledTimes(1);
    },
  );
});

describe("an app's page: reading", () => {
  it("shows a skeleton, then the app's name, whose OAuth app is used and the card", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    showApp();
    expect(screen.getByText("Loading this app")).toBeInTheDocument();
    expect(
      await screen.findByRole("heading", { name: "GitHub" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("Loading this app")).toBeNull();
    expect(
      screen.getByText(
        "Sign-ins to GitHub use OneCLI's OAuth app unless you add your own.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: "Your own OAuth app" }),
    ).toBeInTheDocument();
    expect(api.read.mock.calls).toEqual([["github"]]);
  });

  it("shows the way back to the apps of this organization", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    await openApp();
    // Under the Settings tabs (Apps selected), the trail starts at Apps.
    expect(screen.queryByRole("link", { name: "Settings" })).toBeNull();
    expect(screen.getByRole("link", { name: "App config" })).toHaveAttribute(
      "href",
      "/o/o1/settings/apps",
    );
  });

  it("a server with no OAuth app of its own: add yours to connect", async () => {
    api.list.mockResolvedValue(
      page([summary("github", "GitHub", { serverApp: false })]),
    );
    api.read.mockResolvedValue(unsaved("github"));
    await openApp();
    expect(
      screen.getByText("Add your own OAuth app to connect GitHub."),
    ).toBeInTheDocument();
  });

  it("the line follows what is saved now, not what the list said before", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(saved("github"));
    await openApp();
    expect(
      screen.getByText("Sign-ins to GitHub use your own OAuth app."),
    ).toBeInTheDocument();
  });

  // The list is what says which ids are apps. Its answer is enough: the
  // app's own read has not answered here, and never does.
  it("an id the list does not hold is a page that is not there", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockImplementation(() => new Promise<OrgApp>(() => undefined));
    showApp("no-such-app");
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Your own OAuth app" })).toBe(
      null,
    );
  });

  it.each([403, 404])(
    "a person the API refuses (%i) sees the not found picture and no form",
    async (status) => {
      api.list.mockRejectedValue(refusal(status));
      api.read.mockRejectedValue(refusal(status));
      showApp();
      expect(
        await screen.findByRole("heading", { name: "Not found" }),
      ).toBeInTheDocument();
      expect(screen.queryByLabelText("Client ID")).toBeNull();
      expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    },
  );

  it("the list answers and the app's own read is refused: no form", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockRejectedValue(refusal(403));
    showApp();
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("Client ID")).toBeNull();
  });

  it("a failed read says so and reads again on Try again", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read
      .mockRejectedValueOnce(refusal(500))
      .mockRejectedValueOnce(refusal(500))
      .mockResolvedValue(unsaved("github"));
    showApp();
    expect(
      await screen.findByText("Could not load this app"),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    expect(screen.queryByLabelText("Client ID")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Client ID")).toBeInTheDocument();
  });
});

describe("an app's page: the fields", () => {
  it("fills the settings that are not secret, and leaves the secret empty", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(saved("github"));
    await openApp();
    expect(clientId()).toHaveValue("Iv1.abc");
    expect(clientSecret()).toHaveValue("");
    expect(
      screen.getByText("Leave empty to keep the current one."),
    ).toBeInTheDocument();
  });

  // The no-value test of the screen. Even an answer that carried a secret
  // under the secret field's name puts it in no field and nowhere on the
  // page.
  it("draws no secret, even from an answer that carries one", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(
      saved("github", {
        settings: { clientId: "Iv1.abc", clientSecret: PLANTED },
      }),
    );
    await openApp();
    expect(clientSecret()).toHaveValue("");
    expect(fieldValues()).not.toContain(PLANTED);
    expect(document.body.textContent).not.toContain(PLANTED);
    expect(document.body.innerHTML).not.toContain(PLANTED);
  });

  it("with no secret stored, the secret field does not offer to keep one", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    await openApp();
    expect(screen.queryByText("Leave empty to keep the current one.")).toBe(
      null,
    );
  });

  it("the secret field hides what is typed, and the browser is told not to fill it in", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    await openApp();
    expect(clientSecret()).toHaveAttribute("type", "password");
    expect(clientSecret()).toHaveAttribute("autocomplete", "off");
  });

  it("shows the callback URL of this API, read only, for the app", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    await openApp();
    const url = screen.getByLabelText("Callback URL");
    expect(url).toHaveValue(`${ORIGIN}/v1/apps/github/callback`);
    expect(url).toHaveAttribute("readonly");
    expect(
      screen.getByText("Paste this into your GitHub OAuth app."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy the callback URL" }),
    ).toBeEnabled();
  });

  it("an app of a group shows the group's one callback URL and says it is shared", async () => {
    api.list.mockResolvedValue(
      page([
        summary("gmail", "Gmail", { group: { id: "google", name: "Google" } }),
      ]),
    );
    api.read.mockResolvedValue(unsaved("gmail"));
    await openApp("gmail");
    expect(screen.getByLabelText("Callback URL")).toHaveValue(
      `${ORIGIN}/v1/apps/oauth/google/callback`,
    );
    expect(
      screen.getByText(
        "One OAuth app serves every Google app. Saving it here saves it for all of them.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Paste this into your Google OAuth app."),
    ).toBeInTheDocument();
  });

  it("a field with choices starts on its saved choice and sends the picked one", async () => {
    const environment = field("environment", "Environment", {
      options: [
        { id: "production", label: "Production", warning: null },
        { id: "sandbox", label: "Sandbox", warning: "Sandbox data only." },
      ],
      defaultValue: "production",
    });
    api.list.mockResolvedValue(
      page([
        summary("salesforce", "Salesforce", {
          fields: [...OAUTH_FIELDS, environment],
        }),
      ]),
    );
    api.read.mockResolvedValue(unsaved("salesforce"));
    api.save.mockResolvedValue(saved("salesforce"));
    await openApp("salesforce");
    const group = within(screen.getByRole("group", { name: "Environment" }));
    expect(group.getByRole("radio", { name: "Production" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.queryByText("Sandbox data only.")).toBeNull();
    await userEvent.click(group.getByRole("radio", { name: "Sandbox" }));
    expect(screen.getByText("Sandbox data only.")).toBeInTheDocument();
    await userEvent.type(clientId(), "3MVG9");
    await userEvent.type(clientSecret(), PLANTED);
    await userEvent.click(saveButton());
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
    expect(api.save.mock.calls[0]).toEqual([
      "salesforce",
      { clientId: "3MVG9", clientSecret: PLANTED, environment: "sandbox" },
    ]);
  });
});

describe("an app's page: saving", () => {
  it("cannot save until every field is filled", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    await openApp();
    expect(saveButton()).toBeDisabled();
    await userEvent.type(clientId(), "Iv1.new");
    expect(saveButton()).toBeDisabled();
    await userEvent.type(clientSecret(), PLANTED);
    expect(saveButton()).toBeEnabled();
  });

  it("saves the typed fields for this app and says so, with no question when no account is connected", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    api.save.mockResolvedValue(saved("github"));
    await openApp();
    await userEvent.type(clientId(), " Iv1.new ");
    await userEvent.type(clientSecret(), PLANTED);
    await userEvent.click(saveButton());
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
    expect(api.save.mock.calls[0]).toEqual([
      "github",
      { clientId: "Iv1.new", clientSecret: PLANTED },
    ]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("OAuth app saved"),
    );
  });

  // A saved app in use: changing nothing would still disconnect accounts,
  // so Save is offered only for a change.
  it("an app in use offers Save only once something changed", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(saved("github"));
    await openApp();
    expect(saveButton()).toBeDisabled();
    await userEvent.type(clientId(), "x");
    expect(saveButton()).toBeEnabled();
    await userEvent.clear(clientId());
    await userEvent.type(clientId(), "Iv1.abc");
    expect(saveButton()).toBeDisabled();
    await userEvent.type(clientSecret(), PLANTED);
    expect(saveButton()).toBeEnabled();
  });

  it("leaves an empty secret out of what it sends, so the stored one is kept", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(saved("github"));
    api.save.mockResolvedValue(saved("github"));
    await openApp();
    await userEvent.clear(clientId());
    await userEvent.type(clientId(), "Iv1.new");
    await userEvent.click(saveButton());
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
    const sent = api.save.mock.calls[0]?.[1] ?? {};
    expect(sent).toEqual({ clientId: "Iv1.new" });
    expect("clientSecret" in sent).toBe(false);
  });

  it("with accounts connected, says how many are disconnected and asks before sending", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(
      saved("github", {
        dependents: { orgConnections: 1, vaultConnections: 2 },
      }),
    );
    api.save.mockResolvedValue(saved("github"));
    await openApp();
    expect(
      screen.getByText(
        "Saving or removing disconnects 3 connected accounts made with the OAuth app in use now. Each has to be connected again.",
      ),
    ).toBeInTheDocument();
    await userEvent.type(clientSecret(), PLANTED);
    await userEvent.click(saveButton());
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByRole("heading", { name: "Save your GitHub OAuth app?" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(
        "3 connected accounts will be disconnected. Each has to be connected again, with your own app.",
      ),
    ).toBeInTheDocument();
    expect(api.save).not.toHaveBeenCalled();
    await userEvent.click(
      dialog.getByRole("button", { name: "Save and disconnect" }),
    );
    await waitFor(() => expect(api.save).toHaveBeenCalledTimes(1));
    expect(api.save.mock.calls[0]).toEqual([
      "github",
      { clientId: "Iv1.abc", clientSecret: PLANTED },
    ]);
  });

  it("Cancel in that question sends nothing and keeps what was typed", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(
      saved("github", {
        dependents: { orgConnections: 0, vaultConnections: 1 },
      }),
    );
    await openApp();
    await userEvent.type(clientSecret(), PLANTED);
    await userEvent.click(saveButton());
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(/^1 connected account will be disconnected\./),
    ).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.save).not.toHaveBeenCalled();
    expect(clientSecret()).toHaveValue(PLANTED);
  });

  // The no-value test of a save: once it is done, what was typed is in no
  // field, nowhere on the page and nowhere in what the client holds.
  it("after a save the secret is in no field, not on the page and not in the cache", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read
      .mockResolvedValueOnce(unsaved("github"))
      .mockResolvedValue(
        saved("github", { settings: { clientId: "Iv1.new" } }),
      );
    api.save.mockResolvedValue(
      saved("github", { settings: { clientId: "Iv1.new" } }),
    );
    const { queryClient } = await openApp();
    await userEvent.type(clientId(), "Iv1.new");
    await userEvent.type(clientSecret(), PLANTED);
    await userEvent.click(saveButton());
    await waitFor(() => expect(clientSecret()).toHaveValue(""));
    expect(clientId()).toHaveValue("Iv1.new");
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(queryClient.getMutationCache().getAll()).toEqual([]),
    );
    expect(fieldValues()).not.toContain(PLANTED);
    expect(document.body.innerHTML).not.toContain(PLANTED);
    expect(held(queryClient)).toContain("Iv1.new");
    expect(held(queryClient)).not.toContain(PLANTED);
    expect(
      await screen.findByText("Leave empty to keep the current one."),
    ).toBeInTheDocument();
  });

  it("reads the app and the list again after a save, and does not call the gateway", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    api.save.mockResolvedValue(saved("github"));
    await openApp();
    await userEvent.type(clientId(), "Iv1.new");
    await userEvent.type(clientSecret(), PLANTED);
    await userEvent.click(saveButton());
    await waitFor(() => expect(api.read).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    expect(network).not.toHaveBeenCalled();
  });

  it("a second click while the save is on its way sends nothing more", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    let finish: (app: OrgApp) => void = () => undefined;
    api.save.mockImplementation(
      () =>
        new Promise<OrgApp>((resolve) => {
          finish = resolve;
        }),
    );
    await openApp();
    await userEvent.type(clientId(), "Iv1.new");
    await userEvent.type(clientSecret(), PLANTED);
    await userEvent.click(saveButton());
    const busy = await screen.findByRole("button", { name: "Saving…" });
    expect(busy).toBeDisabled();
    expect(clientId()).toBeDisabled();
    await userEvent.click(busy);
    expect(api.save).toHaveBeenCalledTimes(1);
    finish(saved("github"));
    expect(await screen.findByRole("button", { name: "Save" })).toBeVisible();
  });

  it("a refused save says so in place and keeps every typed value", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    api.save.mockRejectedValue(refusal(500));
    await openApp();
    await userEvent.type(clientId(), "Iv1.new");
    await userEvent.type(clientSecret(), PLANTED);
    await userEvent.click(saveButton());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Could not save. Nothing changed. Try again.",
    );
    expect(alert).toHaveTextContent("req-7");
    expect(alert).not.toHaveTextContent("the API's own words");
    expect(clientId()).toHaveValue("Iv1.new");
    expect(clientSecret()).toHaveValue(PLANTED);
    expect(toast.success).not.toHaveBeenCalled();
    expect(saveButton()).toBeEnabled();
  });

  it.each([
    [
      422,
      "These settings were not accepted. Check each field, then save again.",
    ],
    [403, "You do not have permission to change this app."],
  ])("a %i on save says: %s", async (status, words) => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    api.save.mockRejectedValue(refusal(status));
    await openApp();
    await userEvent.type(clientId(), "Iv1.new");
    await userEvent.type(clientSecret(), PLANTED);
    await userEvent.click(saveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(words);
  });

  // The API disconnects the accounts on a save and on a removal. The page
  // must not promise the opposite anywhere.
  it("nowhere says that sign-ins made before keep working", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(
      saved("github", {
        dependents: { orgConnections: 0, vaultConnections: 2 },
      }),
    );
    await openApp();
    expect(document.body.textContent).not.toMatch(/keep working/i);
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await screen.findByRole("alertdialog");
    expect(document.body.textContent).not.toMatch(/keep working/i);
  });
});

describe("an app's page: removing", () => {
  it("offers Remove only when something is saved", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(unsaved("github"));
    await openApp();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
  });

  it("asks first, with how many accounts are disconnected and what comes after", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(
      saved("github", {
        dependents: { orgConnections: 1, vaultConnections: 1 },
      }),
    );
    await openApp();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByRole("heading", { name: "Remove your GitHub OAuth app?" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(
        "2 connected accounts will be disconnected. New GitHub sign-ins go back to OneCLI's app.",
      ),
    ).toBeInTheDocument();
    expect(api.remove).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.remove).not.toHaveBeenCalled();
  });

  it("on a server with no OAuth app of its own, says the app cannot connect after", async () => {
    api.list.mockResolvedValue(
      page([summary("github", "GitHub", { serverApp: false })]),
    );
    api.read.mockResolvedValue(saved("github"));
    await openApp();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(
      dialog.getByText(
        "GitHub cannot connect until you add an OAuth app again.",
      ),
    ).toBeInTheDocument();
  });

  it("removes this app's own, says so, empties the form and does not call the gateway", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read
      .mockResolvedValueOnce(saved("github"))
      .mockResolvedValue(unsaved("github"));
    api.remove.mockResolvedValue(undefined);
    await openApp();
    expect(clientId()).toHaveValue("Iv1.abc");
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    await userEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Remove",
      }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(api.remove.mock.calls).toEqual([["github"]]);
    expect(toast.success).toHaveBeenCalledWith("OAuth app removed");
    await waitFor(() => expect(clientId()).toHaveValue(""));
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Remove" })).toBeNull(),
    );
    expect(network).not.toHaveBeenCalled();
  });

  it("a refused removal stays open and says nothing changed", async () => {
    api.list.mockResolvedValue(page([GITHUB]));
    api.read.mockResolvedValue(saved("github"));
    api.remove.mockRejectedValue(refusal(500));
    await openApp();
    await userEvent.click(screen.getByRole("button", { name: "Remove" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    await userEvent.click(dialog.getByRole("button", { name: "Remove" }));
    expect(
      await dialog.findByText(
        "Could not remove it. Nothing changed. Try again.",
      ),
    ).toBeInTheDocument();
    expect(dialog.getByText("req-7")).toBeInTheDocument();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });
});
