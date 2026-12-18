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
import type { VaultSource } from "@/lib/api/v2-sources";

// The "External sources" panel, down to the request it sends: the gateway
// client and the options builder are the real ones. Only
// the network and the session are faked.

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/gateway-url", () => ({
  getGatewayApiUrl: () => "https://gw.test",
}));
vi.mock("@/lib/api-fetch", () => ({
  apiFetch: vi.fn(),
  getAuthToken: async () => "session-token",
  getOrganizationId: () => "o1",
}));

const api = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<VaultSource>>>(),
}));
vi.mock("@/lib/api/v2-sources", () => api);

const { SourcesSheet } = await import("./sources-sheet");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { toast } = await import("sonner");

const VAULT = { id: "v1", name: "Engineering" };
const TOKEN = "ops_planted-service-account-token-0123456789";
const PSK = "a".repeat(64);
const CODE = `${PSK}_${"b".repeat(64)}`;
const ECHO = "echoed-back-by-the-gateway-9876543210";

const source = (provider: string): VaultSource => ({
  id: `src-${provider}`,
  provider,
  sessionsCanList: provider === "bitwarden",
  name: null,
  status: "paired",
  lastConnectedAt: null,
  createdAt: "2026-11-04T10:00:00.000Z",
});

const page = (rows: VaultSource[]): V2Page<VaultSource> => ({
  data: rows,
  nextCursor: null,
});

const json = (body: unknown, code = 200) =>
  new Response(JSON.stringify(body), { status: code });

/** What the gateway answers, by call. Each is made fresh for each call. */
const gateway = {
  status: () => json({ connected: true, status_data: null }),
  pair: () => json({ status: "paired" }),
  unpair: () => json({ status: "disconnected" }),
};

const gatewayFetch =
  vi.fn<(input: string, init?: RequestInit) => Promise<Response>>();

interface Sent {
  url: string;
  method: string;
  vault: string | null;
  body: string | null;
}

const sent = (): Sent[] =>
  gatewayFetch.mock.calls.map(([url, init]) => ({
    url,
    method: init?.method ?? "GET",
    vault: new Headers(init?.headers).get("X-Workspace-Id"),
    body: typeof init?.body === "string" ? init.body : null,
  }));

const sentTo = (leaf: string, method: string): Sent[] =>
  sent().filter((call) => call.url.endsWith(leaf) && call.method === method);

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: null,
    message: "The API's own sentence.",
    details: [],
    requestId: "req-7",
  });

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

/** Every word on screen, without what an input holds. */
const words = (): string => document.body.textContent ?? "";

const logged = vi.fn<(...args: unknown[]) => void>();

const show = (open = true) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const user = userEvent.setup();
  const view = render(
    <QueryClientProvider client={client}>
      <SourcesSheet vault={VAULT} open={open} onOpenChange={() => {}} />
    </QueryClientProvider>,
  );
  return { client, user, view };
};

const row = async (name: string) => {
  const panel = within(await screen.findByRole("dialog"));
  const row = (await panel.findByText(name)).closest("li");
  if (!row) throw new Error(`no row for ${name}`);
  return within(row);
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  gateway.status = () => json({ connected: true, status_data: null });
  gateway.pair = () => json({ status: "paired" });
  gateway.unpair = () => json({ status: "disconnected" });
  gatewayFetch.mockImplementation(async (url, init) => {
    if (url.endsWith("/status")) return gateway.status();
    if (url.endsWith("/pair")) {
      return init?.method === "DELETE" ? gateway.unpair() : gateway.pair();
    }
    return json({});
  });
  vi.stubGlobal("fetch", gatewayFetch);
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation(logged);
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  gatewayFetch.mockReset();
  api.list.mockReset();
  logged.mockReset();
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe("the panel, closed and opening", () => {
  it("asks nothing of the API or the gateway while it is closed", async () => {
    api.list.mockResolvedValue(page([]));
    const { client } = show(false);
    // No read is on its way, so none can land later.
    expect(client.isFetching()).toBe(0);
    expect(api.list).not.toHaveBeenCalled();
    expect(gatewayFetch).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows skeleton rows, then every password manager, for this vault", async () => {
    api.list.mockResolvedValue(page([]));
    show();
    const loading = screen.getByRole("status", {
      name: "Loading external sources",
    });
    // As many skeleton rows as the loaded list has rows, so nothing moves.
    expect(loading.children).toHaveLength(3);
    const panel = within(await screen.findByRole("dialog"));
    expect(
      panel.getByRole("heading", { name: "External sources" }),
    ).toBeInTheDocument();
    expect(
      panel.getByText(
        "The password managers Engineering can fetch credentials from. They are fetched on demand. Nothing is stored in OneCLI.",
      ),
    ).toBeInTheDocument();
    expect(await panel.findAllByRole("listitem")).toHaveLength(3);
    expect(screen.queryByRole("status")).toBeNull();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(api.list).toHaveBeenCalledWith("v1");
  });

  it("with none paired: both say so, offer Connect, and the gateway is not asked", async () => {
    api.list.mockResolvedValue(page([]));
    const { client } = show();
    const bitwarden = await row("Bitwarden");
    const onepassword = await row("1Password");
    expect(bitwarden.getByText("Not connected")).toBeInTheDocument();
    expect(onepassword.getByText("Not connected")).toBeInTheDocument();
    expect(
      bitwarden.getByRole("button", { name: "Connect Bitwarden" }),
    ).toBeInTheDocument();
    expect(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    ).toBeInTheDocument();
    expect(bitwarden.queryByRole("button", { name: /Disconnect/ })).toBeNull();
    // No status read is on its way, so none can reach the gateway later.
    expect(client.isFetching()).toBe(0);
    expect(gatewayFetch).not.toHaveBeenCalled();
  });
});

describe("a paired password manager", () => {
  // The two kinds are used differently, and the API says which a pairing
  // is: each row says its own, so nobody pairs one and wonders why an
  // agent gets nothing from it.
  it("says on its row how it is used, by the API's word for it", async () => {
    api.list.mockResolvedValue(
      page([source("bitwarden"), source("onepassword")]),
    );
    show();
    const bitwarden = await row("Bitwarden");
    const onepassword = await row("1Password");
    expect(
      bitwarden.getByText(
        "An agent session uses it only when it was started with it, or given it after.",
      ),
    ).toBeInTheDocument();
    expect(
      onepassword.getByText(
        "A key that points at it works for every agent session that has the key.",
      ),
    ).toBeInTheDocument();
  });

  it("says nothing of its use while it is not paired", async () => {
    api.list.mockResolvedValue(page([]));
    show();
    const bitwarden = await row("Bitwarden");
    expect(bitwarden.queryByText(/agent session/)).toBeNull();
  });

  it("says since when, and Connected once the gateway says it is reachable", async () => {
    api.list.mockResolvedValue(page([source("bitwarden")]));
    show();
    const bitwarden = await row("Bitwarden");
    expect(bitwarden.getByText(/^Connected .*2026/)).toBeInTheDocument();
    expect(await bitwarden.findByText("Connected")).toBeInTheDocument();
    expect(
      bitwarden.getByRole("button", { name: "Disconnect Bitwarden" }),
    ).toBeInTheDocument();
    expect(bitwarden.queryByRole("button", { name: /Check/ })).toBeNull();
    expect(sentTo("/v1/vault/bitwarden/status", "GET")).toHaveLength(1);
    // The other one is not paired: the gateway is not asked about it.
    expect(sentTo("/v1/vault/onepassword/status", "GET")).toHaveLength(0);
    expect(
      (await row("1Password")).getByText("Not connected"),
    ).toBeInTheDocument();
  });

  it("claims only Paired until the gateway has answered", async () => {
    api.list.mockResolvedValue(page([source("onepassword")]));
    let answer: (resp: Response) => void = () => {};
    gatewayFetch.mockImplementation(
      () => new Promise<Response>((resolve) => (answer = resolve)),
    );
    show();
    const onepassword = await row("1Password");
    expect(await onepassword.findByText("Paired")).toBeInTheDocument();
    answer(json({ connected: true, status_data: null }));
    expect(await onepassword.findByText("Connected")).toBeInTheDocument();
  });

  it("says Not reachable with none of the gateway's words, and checks again when asked", async () => {
    api.list.mockResolvedValue(page([source("bitwarden")]));
    gateway.status = () =>
      json({
        connected: false,
        name: ECHO,
        status_data: { last_error: ECHO, fingerprint: ECHO },
      });
    const { user, client } = show();
    const bitwarden = await row("Bitwarden");
    expect(await bitwarden.findByText("Not reachable")).toBeInTheDocument();
    expect(words()).not.toContain(ECHO);
    expect(held(client)).not.toContain(ECHO);

    gateway.status = () => json({ connected: true, status_data: null });
    await user.click(
      bitwarden.getByRole("button", { name: "Check Bitwarden again" }),
    );
    expect(await bitwarden.findByText("Connected")).toBeInTheDocument();
    expect(sentTo("/v1/vault/bitwarden/status", "GET")).toHaveLength(2);
    expect(bitwarden.queryByRole("button", { name: /Check/ })).toBeNull();
  });

  it("when the gateway cannot be asked: Paired, one fixed sentence, Check again, and Disconnect stays", async () => {
    api.list.mockResolvedValue(page([source("bitwarden")]));
    gateway.status = () => json({ error: ECHO }, 500);
    show();
    const bitwarden = await row("Bitwarden");
    expect(
      await bitwarden.findByText("Could not check whether it can be reached."),
    ).toBeInTheDocument();
    expect(bitwarden.getByText("Paired")).toBeInTheDocument();
    expect(
      bitwarden.getByRole("button", { name: "Check Bitwarden again" }),
    ).toBeInTheDocument();
    expect(
      bitwarden.getByRole("button", { name: "Disconnect Bitwarden" }),
    ).toBeInTheDocument();
    expect(words()).not.toContain(ECHO);
    // No second try on its own: "Check again" is the person's to press.
    expect(sentTo("/v1/vault/bitwarden/status", "GET")).toHaveLength(1);
  });
});

describe("a list the API does not give", () => {
  it.each([403, 404])(
    "a refusal (%i): one sentence, none of the API's words, no request id, no rows",
    async (status) => {
      api.list.mockRejectedValue(refusal(status));
      show();
      expect(
        await screen.findByText(
          "You cannot see this vault's external sources.",
        ),
      ).toBeInTheDocument();
      expect(words()).not.toContain("The API's own sentence.");
      expect(words()).not.toContain("req-7");
      expect(screen.queryAllByRole("listitem")).toHaveLength(0);
      expect(screen.queryByRole("button", { name: /Connect/ })).toBeNull();
      expect(api.list).toHaveBeenCalledTimes(1);
      expect(gatewayFetch).not.toHaveBeenCalled();
    },
  );

  it("a server error: says so with the request id, and Try again reads again", async () => {
    api.list.mockRejectedValue(refusal(500));
    const { user } = show();
    expect(
      await screen.findByText(/Could not load the external sources\./),
    ).toBeInTheDocument();
    expect(screen.getByText("req-7")).toBeInTheDocument();
    expect(words()).not.toContain("The API's own sentence.");
    const before = api.list.mock.calls.length;
    api.list.mockResolvedValue(page([]));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findAllByRole("listitem")).toHaveLength(3);
    expect(api.list.mock.calls.length).toBe(before + 1);
  });
});

describe("connecting", () => {
  it("pairs 1Password with this vault, then reads again and keeps the token nowhere", async () => {
    api.list.mockResolvedValueOnce(page([]));
    api.list.mockResolvedValue(page([source("onepassword")]));
    const { user, client } = show();
    const onepassword = await row("1Password");
    await user.click(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    );
    const field = onepassword.getByLabelText("Service account token");
    expect(field).toHaveAttribute("type", "password");
    expect(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    ).toBeDisabled();
    await user.type(field, TOKEN);
    expect(sentTo("/pair", "POST")).toHaveLength(0);
    await user.click(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    );

    expect(
      await onepassword.findByRole("button", { name: "Disconnect 1Password" }),
    ).toBeInTheDocument();
    const posts = sentTo("/v1/vault/onepassword/pair", "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.vault).toBe("v1");
    expect(JSON.parse(posts[0]?.body ?? "null")).toEqual({
      service_account_token: TOKEN,
    });
    await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));
    // The gateway did the write and drops its own cache: the browser asks
    // for no flush.
    expect(sentTo("/v1/cache/invalidate", "POST")).toHaveLength(0);
    expect(toast.success).toHaveBeenCalledWith("1Password connected");

    expect(onepassword.queryByLabelText("Service account token")).toBeNull();
    expect(document.body.innerHTML).not.toContain(TOKEN);
    expect(held(client)).not.toContain(TOKEN);
    expect(JSON.stringify(vi.mocked(toast.success).mock.calls)).not.toContain(
      TOKEN,
    );
    expect(JSON.stringify(logged.mock.calls)).not.toContain(TOKEN);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("pairs Bitwarden with this vault from a whole pairing code", async () => {
    api.list.mockResolvedValueOnce(page([]));
    api.list.mockResolvedValue(page([source("bitwarden")]));
    const { user, client } = show();
    const bitwarden = await row("Bitwarden");
    await user.click(
      bitwarden.getByRole("button", { name: "Connect Bitwarden" }),
    );
    const field = bitwarden.getByLabelText("Pairing code");
    expect(field).toHaveAttribute("type", "password");
    await user.click(field);
    await user.paste(CODE);
    await user.click(
      bitwarden.getByRole("button", { name: "Connect Bitwarden" }),
    );
    expect(
      await bitwarden.findByRole("button", { name: "Disconnect Bitwarden" }),
    ).toBeInTheDocument();
    const posts = sentTo("/v1/vault/bitwarden/pair", "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.vault).toBe("v1");
    expect(JSON.parse(posts[0]?.body ?? "null")).toEqual({
      psk_hex: PSK,
      fingerprint_hex: "b".repeat(64),
    });
    expect(toast.success).toHaveBeenCalledWith("Bitwarden connected");
    expect(document.body.innerHTML).not.toContain(PSK);
    expect(held(client)).not.toContain(PSK);
  });

  it("pairs Keeper Security from a one-time access token, the default method", async () => {
    api.list.mockResolvedValueOnce(page([]));
    api.list.mockResolvedValue(page([source("keepersecurity")]));
    const { user } = show();
    const keeper = await row("Keeper Security");
    await user.click(
      keeper.getByRole("button", { name: "Connect Keeper Security" }),
    );
    expect(keeper.getByLabelText("Configuration method")).toHaveTextContent(
      "One-time access token",
    );
    const field = keeper.getByLabelText("One-time access token");
    expect(field).toHaveAttribute("type", "password");
    await user.click(field);
    await user.paste("US:planted-one-time-token");
    await user.click(
      keeper.getByRole("button", { name: "Connect Keeper Security" }),
    );
    expect(
      await keeper.findByRole("button", {
        name: "Disconnect Keeper Security",
      }),
    ).toBeInTheDocument();
    const posts = sentTo("/v1/vault/keepersecurity/pair", "POST");
    expect(posts).toHaveLength(1);
    expect(posts[0]?.vault).toBe("v1");
    expect(JSON.parse(posts[0]?.body ?? "null")).toEqual({
      one_time_token: "US:planted-one-time-token",
    });
  });

  it("pairs Keeper Security from a configuration, as the method picked", async () => {
    api.list.mockResolvedValueOnce(page([]));
    api.list.mockResolvedValue(page([source("keepersecurity")]));
    const { user } = show();
    const keeper = await row("Keeper Security");
    await user.click(
      keeper.getByRole("button", { name: "Connect Keeper Security" }),
    );
    await user.click(keeper.getByLabelText("Configuration method"));
    await user.click(
      await screen.findByRole("option", { name: "Base64 configuration" }),
    );
    const field = keeper.getByLabelText("Base64 configuration");
    await user.click(field);
    await user.paste("eyJob3N0bmFtZSI6In0=");
    await user.click(
      keeper.getByRole("button", { name: "Connect Keeper Security" }),
    );
    await waitFor(() =>
      expect(sentTo("/v1/vault/keepersecurity/pair", "POST")).toHaveLength(1),
    );
    expect(
      JSON.parse(
        sentTo("/v1/vault/keepersecurity/pair", "POST")[0]?.body ?? "null",
      ),
    ).toEqual({
      ksm_config: "eyJob3N0bmFtZSI6In0=",
      ksm_config_format: "base64",
    });
  });

  it("sends nothing for half a pairing code, and says what is wrong", async () => {
    api.list.mockResolvedValue(page([]));
    const { user } = show();
    const bitwarden = await row("Bitwarden");
    await user.click(
      bitwarden.getByRole("button", { name: "Connect Bitwarden" }),
    );
    await user.click(bitwarden.getByLabelText("Pairing code"));
    await user.paste(PSK);
    await user.click(
      bitwarden.getByRole("button", { name: "Connect Bitwarden" }),
    );
    expect(await bitwarden.findByRole("alert")).toHaveTextContent(
      "This is not a whole pairing code. Paste all of it.",
    );
    expect(gatewayFetch).not.toHaveBeenCalled();
    expect(bitwarden.getByLabelText("Pairing code")).toHaveValue(PSK);
  });

  it("on a failure that repeats the token: one fixed sentence, the token on screen only in its own field", async () => {
    api.list.mockResolvedValue(page([]));
    gateway.pair = () =>
      json({ error: `token validation failed: ${ECHO} ${TOKEN}` }, 400);
    const { user } = show();
    const onepassword = await row("1Password");
    await user.click(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    );
    await user.type(onepassword.getByLabelText("Service account token"), TOKEN);
    await user.click(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    );

    expect(await onepassword.findByRole("alert")).toHaveTextContent(
      "1Password did not accept this token. Check it and try again.",
    );
    // What was typed is kept, so the person can correct it.
    expect(onepassword.getByLabelText("Service account token")).toHaveValue(
      TOKEN,
    );
    expect(words()).not.toContain(TOKEN);
    expect(words()).not.toContain(ECHO);
    // The markup holds the token once: as the value of its own field.
    const field = onepassword.getByLabelText("Service account token");
    expect(document.body.innerHTML.split(TOKEN)).toHaveLength(2);
    expect(field.getAttribute("value")).toBe(TOKEN);
    expect(field).toHaveAttribute("type", "password");
    expect(document.body.innerHTML).not.toContain(ECHO);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(JSON.stringify(logged.mock.calls)).not.toContain(TOKEN);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(ECHO);
    // Nothing was read again: nothing changed.
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(sentTo("/v1/cache/invalidate", "POST")).toHaveLength(0);
  });

  it("keeps a failed token nowhere once its form is closed", async () => {
    api.list.mockResolvedValue(page([]));
    gateway.pair = () => json({ error: `encryption failed: ${TOKEN}` }, 400);
    const { user, client } = show();
    const onepassword = await row("1Password");
    await user.click(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    );
    await user.type(onepassword.getByLabelText("Service account token"), TOKEN);
    await user.click(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    );
    expect(await onepassword.findByRole("alert")).toHaveTextContent(
      "Could not connect 1Password. Nothing changed. Try again.",
    );
    await user.click(onepassword.getByRole("button", { name: "Cancel" }));
    expect(onepassword.queryByLabelText("Service account token")).toBeNull();
    await waitFor(() => expect(held(client)).not.toContain(TOKEN));
    expect(document.body.innerHTML).not.toContain(TOKEN);
  });

  it.each([
    [401, "You cannot change this vault's external sources."],
    [502, "Could not connect 1Password. Nothing changed. Try again."],
  ])(
    "a %i from the gateway reads as its fixed sentence",
    async (code, says) => {
      api.list.mockResolvedValue(page([]));
      gateway.pair = () => new Response(ECHO, { status: code });
      const { user } = show();
      const onepassword = await row("1Password");
      await user.click(
        onepassword.getByRole("button", { name: "Connect 1Password" }),
      );
      await user.type(
        onepassword.getByLabelText("Service account token"),
        TOKEN,
      );
      await user.click(
        onepassword.getByRole("button", { name: "Connect 1Password" }),
      );
      expect(await onepassword.findByRole("alert")).toHaveTextContent(says);
      expect(words()).not.toContain(ECHO);
    },
  );
});

describe("disconnecting", () => {
  const openDialog = async () => {
    api.list.mockResolvedValueOnce(page([source("bitwarden")]));
    const view = show();
    const bitwarden = await row("Bitwarden");
    await view.user.click(
      bitwarden.getByRole("button", { name: "Disconnect Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    return { ...view, bitwarden, dialog };
  };

  it("asks first, in the vault's name, and sends nothing until confirmed", async () => {
    api.list.mockResolvedValue(page([source("bitwarden")]));
    const { dialog, user } = await openDialog();
    expect(
      dialog.getByRole("heading", {
        name: "Disconnect Bitwarden from Engineering?",
      }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(
        "The agent sessions on Engineering that were given it stop getting credentials from it on their next request.",
      ),
    ).toBeInTheDocument();
    expect(sentTo("/pair", "DELETE")).toHaveLength(0);
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(sentTo("/pair", "DELETE")).toHaveLength(0);
  });

  it("unpairs this vault, then reads again", async () => {
    api.list.mockResolvedValue(page([]));
    const { dialog, user, bitwarden } = await openDialog();
    await user.click(dialog.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    const deletes = sentTo("/v1/vault/bitwarden/pair", "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]?.vault).toBe("v1");
    expect(deletes[0]?.body).toBeNull();
    expect(sentTo("/v1/cache/invalidate", "POST")).toHaveLength(0);
    expect(toast.success).toHaveBeenCalledWith("Bitwarden disconnected");
    expect(await bitwarden.findByText("Not connected")).toBeInTheDocument();
    expect(api.list).toHaveBeenCalledTimes(2);
  });

  it("on a failure: stays open with one fixed sentence, nothing read again", async () => {
    api.list.mockResolvedValue(page([source("bitwarden")]));
    gateway.unpair = () => json({ error: ECHO }, 500);
    const { dialog, user } = await openDialog();
    await user.click(dialog.getByRole("button", { name: "Disconnect" }));
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "Could not disconnect Bitwarden. Nothing changed. Try again.",
    );
    expect(words()).not.toContain(ECHO);
    expect(toast.success).not.toHaveBeenCalled();
    expect(api.list).toHaveBeenCalledTimes(1);
    expect(sentTo("/v1/cache/invalidate", "POST")).toHaveLength(0);
  });
});

describe("the vault every gateway call names", () => {
  it("is this panel's vault for the status, the pairing and the unpairing", async () => {
    api.list.mockResolvedValueOnce(page([source("bitwarden")]));
    api.list.mockResolvedValueOnce(page([source("bitwarden")]));
    api.list.mockResolvedValue(page([source("bitwarden")]));
    const { user } = show();
    const onepassword = await row("1Password");
    await user.click(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    );
    await user.type(onepassword.getByLabelText("Service account token"), TOKEN);
    await user.click(
      onepassword.getByRole("button", { name: "Connect 1Password" }),
    );
    await waitFor(() => expect(sentTo("/pair", "POST")).toHaveLength(1));
    const bitwarden = await row("Bitwarden");
    await user.click(
      bitwarden.getByRole("button", { name: "Disconnect Bitwarden" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    await user.click(dialog.getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(sentTo("/pair", "DELETE")).toHaveLength(1));

    const calls = sent();
    expect(sentTo("/status", "GET").length).toBeGreaterThan(0);
    expect(sentTo("/pair", "POST")).toHaveLength(1);
    expect(sentTo("/pair", "DELETE")).toHaveLength(1);
    expect(calls.map((call) => call.vault)).toEqual(calls.map(() => "v1"));
    expect(calls.every((call) => call.url.startsWith("https://gw.test/"))).toBe(
      true,
    );
  });
});
