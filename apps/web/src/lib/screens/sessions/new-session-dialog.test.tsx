// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSession,
  AgentSessionListQuery,
  AgentSessionSummary,
  ChangeAgentSession,
  StartAgentSession,
  StartedAgentSession,
} from "@/lib/api/v2-agent-sessions";
import type { App } from "@/lib/api/v2-apps";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";
import type { Vault } from "@/lib/api/v2-vaults";
import { stubMatchMedia } from "@/test/match-media";

const nav = vi.hoisted(() => ({
  search: "",
  pushUrl: vi.fn<(href: string) => void>(),
  replaceUrl: vi.fn<(href: string) => void>(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/o/o1/v/v1/sessions",
  useSearchParams: () => new URLSearchParams(nav.search),
}));
vi.mock("@/lib/shallow-url", () => ({
  pushUrl: nav.pushUrl,
  replaceUrl: nav.replaceUrl,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// The build's shared services, as the seam gives them. Empty: what the
// open-source build's stand-in answers, a build with no shared services.
const sharedSeam = vi.hoisted(() => ({
  options:
    [] as import("@/lib/screens/sessions/session-service-words").PickableService[],
  failed: false,
  canOpen: false,
}));
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: () => null,
  useSharedServiceOptions: () => ({
    data: sharedSeam.failed ? undefined : sharedSeam.options,
    isError: sharedSeam.failed,
    error: null,
  }),
  useCanOpenSharedServices: () => sharedSeam.canOpen,
}));
const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);
const sessionsApi = vi.hoisted(() => ({
  list: vi.fn<
    (query: AgentSessionListQuery) => Promise<V2Page<AgentSessionSummary>>
  >(),
  get: vi.fn<(id: string) => Promise<AgentSession>>(),
  start: vi.fn<(body: StartAgentSession) => Promise<StartedAgentSession>>(),
  change:
    vi.fn<(id: string, body: ChangeAgentSession) => Promise<AgentSession>>(),
  end: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));
// The vault's paired password managers. None, unless a test pairs one.
const sourcesApi = vi.hoisted(() => ({
  list: vi.fn(
    async (): Promise<
      import("@/lib/api/v2-client").V2Page<
        import("@/lib/api/v2-sources").VaultSource
      >
    > => ({ data: [], nextCursor: null }),
  ),
}));
vi.mock("@/lib/api/v2-sources", () => sourcesApi);
const servicesApi = vi.hoisted(() => ({
  list: vi.fn<
    (vaultId: string, cursor?: string | null) => Promise<V2Page<Service>>
  >(),
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  ...servicesApi,
}));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: vi.fn(
    async (): Promise<V2Page<App>> => ({ data: [], nextCursor: null }),
  ),
}));

const { NewSessionDialog } = await import("./new-session-dialog");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aSession } = await import("@/lib/screens/sessions/session-fixtures");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

// Built from parts: a scanner reads the shape, not the word "planted".
const TOKEN = ["oc", "agent", "PLANTED-do-not-keep-0000000000"].join("_");

const ENGINEERING: Vault = aVault({
  serviceCount: 2,
});

const service = (n: number, over: Partial<Service> = {}): Service =>
  aService({ id: `svc${n}`, name: `Service ${n}`, ...over });

const refusal = (status: number, message = "from the api") =>
  new V2ApiError({
    status,
    code: null,
    message,
    details: [],
    requestId: "req-7",
  });

const page = <T,>(data: T[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

/** The dialog is opened by a vault's Agent sessions page: this stands in
 *  for it. */
const Opener = () => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        New agent session
      </button>
      <NewSessionDialog
        orgId="o1"
        vault={{ id: "v1", name: "Engineering" }}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
};

const show = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <Opener />
    </QueryClientProvider>,
  );
  return { client, ...view };
};

beforeEach(() => {
  stubMatchMedia();
  for (const fn of Object.values(sessionsApi)) fn.mockReset();
  sessionsApi.list.mockResolvedValue(page<AgentSessionSummary>([]));
  servicesApi.list
    .mockReset()
    .mockResolvedValue(page([service(1), service(2)]));
  vaultsApi.get.mockReset().mockResolvedValue(ENGINEERING);
  nav.pushUrl.mockReset();
  nav.replaceUrl.mockReset();
  sharedSeam.options = [];
  sharedSeam.failed = false;
  sharedSeam.canOpen = false;
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("New agent session", () => {
  // The list has answered first: the button that is clicked is the one
  // that stays.
  const clickNew = async () => {
    await userEvent.click(
      screen.getByRole("button", { name: "New agent session" }),
    );
  };
  const openDialog = async () => {
    show();
    await clickNew();
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("checkbox", { name: /Service 1/ });
    return within(dialog);
  };
  const started = (): StartedAgentSession => ({
    ...aSession({ id: "s5", name: "release-bot" }),
    token: TOKEN,
    gateway: { address: "gw.example.test:10255", scheme: "https" },
  });

  it("Start is off until a service is ticked", async () => {
    const dialog = await openDialog();
    const start = dialog.getByRole("button", { name: "Start session" });
    expect(start).toBeDisabled();
    expect(dialog.getByText("0 of 2 selected")).toBeInTheDocument();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    expect(start).toBeEnabled();
    expect(dialog.getByText("1 of 2 selected")).toBeInTheDocument();
    expect(sessionsApi.start).not.toHaveBeenCalled();
  });

  describe("the vault's paired password managers", () => {
    const BITWARDEN = {
      id: "src1",
      provider: "bitwarden",
      sessionsCanList: true,
      name: null,
      status: "paired",
      lastConnectedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    beforeEach(() => {
      sourcesApi.list.mockResolvedValue({
        data: [BITWARDEN],
        nextCursor: null,
      });
    });
    afterEach(() => {
      sourcesApi.list.mockReset();
    });

    // A session reads from a password manager only when it lists it, and
    // the API's "all" never takes one: neither does Select all.
    it("lists one as a row that Select all never ticks, and a start sends none", async () => {
      sessionsApi.start.mockResolvedValue(started());
      const dialog = await openDialog();
      const row = dialog.getByRole("checkbox", {
        name: "Bitwarden: every login it holds",
      });
      expect(dialog.getByText("Password managers")).toBeInTheDocument();
      expect(dialog.getByText("Not ticked by Select all")).toBeInTheDocument();
      await userEvent.click(
        dialog.getByRole("checkbox", { name: "Select all" }),
      );
      expect(row).not.toBeChecked();
      expect(dialog.getByText("2 of 2 selected")).toBeInTheDocument();
      await userEvent.click(
        dialog.getByRole("button", { name: "Start session" }),
      );
      await screen.findByRole("heading", { name: "Copy the token now" });
      expect(sessionsApi.start.mock.calls[0]?.[0]).not.toHaveProperty(
        "sourceIds",
      );
    });

    it("a ticked one is sent by its id, beside the services", async () => {
      sessionsApi.start.mockResolvedValue(started());
      const dialog = await openDialog();
      await userEvent.click(
        dialog.getByRole("checkbox", { name: /Service 1/ }),
      );
      await userEvent.click(
        dialog.getByRole("checkbox", {
          name: "Bitwarden: every login it holds",
        }),
      );
      await userEvent.click(
        dialog.getByRole("button", { name: "Start session" }),
      );
      await screen.findByRole("heading", { name: "Copy the token now" });
      expect(sessionsApi.start.mock.calls[0]?.[0]).toMatchObject({
        services: ["svc1"],
        sourceIds: ["src1"],
      });
    });

    // The API says a session cannot list this one (`sessionsCanList`
    // false): ticking it would give nothing, and the API refuses it.
    const BY_KEYS = {
      ...BITWARDEN,
      id: "src2",
      provider: "onepassword",
      sessionsCanList: false,
    };

    it("one a session cannot list has no tick, and its row says how it is used", async () => {
      sourcesApi.list.mockResolvedValue({
        data: [BITWARDEN, BY_KEYS],
        nextCursor: null,
      });
      sessionsApi.start.mockResolvedValue(started());
      const dialog = await openDialog();
      expect(
        dialog.getByText("1Password", { exact: false }).closest("p"),
      ).toHaveTextContent(
        "1Password: used through keys that point at it, by every agent session that has the key",
      );
      expect(dialog.queryByRole("checkbox", { name: /1Password/ })).toBeNull();
      // The one that can be listed keeps its tick, and only it is sent.
      await userEvent.click(
        dialog.getByRole("checkbox", {
          name: "Bitwarden: every login it holds",
        }),
      );
      await userEvent.click(
        dialog.getByRole("button", { name: "Start session" }),
      );
      await screen.findByRole("heading", { name: "Copy the token now" });
      expect(sessionsApi.start.mock.calls[0]?.[0]).toMatchObject({
        sourceIds: ["src1"],
      });
    });

    // A list read before the API's answer changed still says 1Password
    // can be listed. The server refuses it. Its sentence is shown, once,
    // at the password managers, and the list is read again. The new list
    // says it cannot be listed: its tick goes, and the next start is sent
    // without it.
    it("shows the API's sentence at the password managers when it refuses one that was ticked, and sends without it once the list says so", async () => {
      sourcesApi.list
        .mockReset()
        .mockResolvedValueOnce({
          data: [{ ...BY_KEYS, sessionsCanList: true }],
          nextCursor: null,
        })
        .mockResolvedValue({ data: [BY_KEYS], nextCursor: null });
      sessionsApi.start.mockRejectedValueOnce(
        new V2ApiError({
          status: 422,
          code: "validation_failed",
          message:
            "1Password is used through keys that point at it, so an agent session cannot list it.",
          details: [
            { field: "sources", issue: "source_not_listable", message: "no" },
          ],
          requestId: "req-9",
        }),
      );
      sessionsApi.start.mockResolvedValue(started());
      const dialog = await openDialog();
      await userEvent.click(
        dialog.getByRole("checkbox", { name: /Service 1/ }),
      );
      await userEvent.click(
        dialog.getByRole("checkbox", {
          name: "1Password: every login it holds",
        }),
      );
      await userEvent.click(
        dialog.getByRole("button", { name: "Start session" }),
      );
      const alerts = await dialog.findAllByRole("alert");
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toHaveTextContent(
        "1Password is used through keys that point at it, so an agent session cannot list it.",
      );
      // At the list, not under the form: it is the list's description.
      expect(
        dialog.getByRole("group", { name: "Services" }),
      ).toHaveAccessibleDescription(
        "1Password is used through keys that point at it, so an agent session cannot list it.",
      );
      await waitFor(() => expect(sourcesApi.list).toHaveBeenCalledTimes(2));
      // The new list: a row with no tick that says how it is used.
      await waitFor(() =>
        expect(
          dialog.queryByRole("checkbox", { name: /1Password/ }),
        ).toBeNull(),
      );
      expect(
        dialog
          .getByText(/used through keys that point at it, by every/)
          .closest("p"),
      ).toHaveTextContent(
        "1Password: used through keys that point at it, by every agent session that has the key",
      );
      await userEvent.click(
        dialog.getByRole("button", { name: "Start session" }),
      );
      await screen.findByRole("heading", { name: "Copy the token now" });
      expect(sessionsApi.start.mock.calls[0]?.[0]).toMatchObject({
        sourceIds: ["src2"],
      });
      expect(sessionsApi.start.mock.calls[1]?.[0]?.sourceIds ?? []).toEqual([]);
    });

    it("says so when they cannot be read, and the services still start a session", async () => {
      sourcesApi.list.mockRejectedValue(
        new V2ApiError({
          status: 403,
          code: null,
          message: "no",
          details: [],
          requestId: null,
        }),
      );
      const dialog = await openDialog();
      expect(
        await dialog.findByText(
          "Could not load this vault's password managers. None is listed.",
        ),
      ).toBeInTheDocument();
      await userEvent.click(
        dialog.getByRole("checkbox", { name: /Service 1/ }),
      );
      expect(
        dialog.getByRole("button", { name: "Start session" }),
      ).toBeEnabled();
    });
  });

  it("Select all ticks what the search shows, and no more", async () => {
    const dialog = await openDialog();
    await userEvent.type(
      dialog.getByRole("searchbox", { name: "Search services" }),
      "service 2",
    );
    expect(dialog.queryByRole("checkbox", { name: /Service 1/ })).toBeNull();
    await userEvent.click(dialog.getByRole("checkbox", { name: "Select all" }));
    expect(dialog.getByText("1 of 2 selected")).toBeInTheDocument();
  });

  it("starts on this vault with the ticked services, 7 days, and no name when none is typed", async () => {
    sessionsApi.start.mockResolvedValue(started());
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 2/ }));
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    await screen.findByRole("heading", { name: "Copy the token now" });
    expect(sessionsApi.start).toHaveBeenCalledTimes(1);
    const body = sessionsApi.start.mock.calls[0]?.[0];
    expect(body).toMatchObject({ vaultId: "v1", services: ["svc2"] });
    expect(body).not.toHaveProperty("name");
    expect(body).toMatchObject({ expiresIn: 7 * 24 * 60 * 60 });
  });

  it("sends the name that was typed, trimmed", async () => {
    sessionsApi.start.mockResolvedValue(started());
    const dialog = await openDialog();
    await userEvent.type(dialog.getByLabelText(/^Name/), "  release-bot ");
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    await screen.findByRole("heading", { name: "Copy the token now" });
    expect(sessionsApi.start.mock.calls[0]?.[0]).toMatchObject({
      name: "release-bot",
    });
  });

  it("shows the token once, and keeps it out of the cache, the URL and storage", async () => {
    sessionsApi.start.mockResolvedValue(started());
    show();
    await clickNew();
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(
      await dialog.findByRole("checkbox", { name: /Service 1/ }),
    );
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    expect(await screen.findByLabelText("The session's token")).toHaveValue(
      TOKEN,
    );
    expect(window.location.href).not.toContain(TOKEN);
    for (const store of [window.localStorage, window.sessionStorage])
      expect(JSON.stringify({ ...store })).not.toContain(TOKEN);
    for (const call of [
      ...nav.pushUrl.mock.calls,
      ...nav.replaceUrl.mock.calls,
    ])
      expect(JSON.stringify(call)).not.toContain(TOKEN);
  });

  describe("with the organization's shared services", () => {
    const sharedKey = (over: object = {}) => ({
      id: "sh1",
      kind: "llm_key" as const,
      app: "anthropic",
      name: "Team Anthropic key",
      state: "ready" as const,
      permissionSummary: {
        service: "allow" as const,
        allow: 0,
        ask: 0,
        never: 0,
      },
      shared: { usable: true },
      ...over,
    });

    it("lists a shared service with a Shared chip, and a start sends its id", async () => {
      sharedSeam.options = [sharedKey()];
      sessionsApi.start.mockResolvedValue(started());
      const dialog = await openDialog();
      expect(dialog.getByText("Shared")).toBeInTheDocument();
      expect(dialog.getByText("0 of 3 selected")).toBeInTheDocument();
      await userEvent.click(
        dialog.getByRole("checkbox", { name: /Team Anthropic key/ }),
      );
      await userEvent.click(
        dialog.getByRole("button", { name: "Start session" }),
      );
      await waitFor(() =>
        expect(sessionsApi.start).toHaveBeenCalledWith(
          expect.objectContaining({ services: ["sh1"] }),
        ),
      );
    });

    it("greys one no session can be given now, says why, and Select all leaves it out", async () => {
      sharedSeam.options = [
        sharedKey(),
        sharedKey({
          id: "sh2",
          name: "Old shared key",
          shared: { usable: false },
        }),
        sharedKey({
          id: "sh3",
          kind: "app",
          app: "github",
          name: "Shared GitHub",
          state: "reauth_required",
          shared: { usable: false },
        }),
      ];
      sessionsApi.start.mockResolvedValue(started());
      const dialog = await openDialog();
      const off = dialog.getByRole("checkbox", { name: /Old shared key/ });
      expect(off).toBeDisabled();
      expect(
        dialog.getByText(
          "Turned off by an admin. No agent session can use it now.",
        ),
      ).toBeInTheDocument();
      expect(
        dialog.getByRole("checkbox", { name: /Shared GitHub/ }),
      ).toBeDisabled();
      expect(
        dialog.getByText(
          "Not connected now. An admin connects it again in Settings, and then a session can use it.",
        ),
      ).toBeInTheDocument();
      // The count is of what can be ticked: two of the vault's own and one shared.
      expect(dialog.getByText("0 of 3 selected")).toBeInTheDocument();
      await userEvent.click(
        dialog.getByRole("checkbox", { name: "Select all" }),
      );
      expect(dialog.getByText("3 of 3 selected")).toBeInTheDocument();
      expect(off).not.toBeChecked();
      await userEvent.click(
        dialog.getByRole("button", { name: "Start session" }),
      );
      await waitFor(() => expect(sessionsApi.start).toHaveBeenCalled());
      const sent = sessionsApi.start.mock.calls[0]?.[0].services;
      expect(sent).toHaveLength(3);
      expect(sent).toContain("sh1");
      expect(sent).not.toContain("sh2");
      expect(sent).not.toContain("sh3");
    });

    it("lists the vault's own alone, and says so, when the shared ones cannot be read", async () => {
      sharedSeam.failed = true;
      const dialog = await openDialog();
      expect(dialog.getByText("0 of 2 selected")).toBeInTheDocument();
      expect(
        dialog.getByText(
          /Could not load the services your organization shares/,
        ),
      ).toBeInTheDocument();
    });

    it("in a build with no shared services the list is the vault's own, with no chip", async () => {
      // What the open-source build's stand-in answers.
      sharedSeam.options = [];
      const dialog = await openDialog();
      expect(dialog.getByText("0 of 2 selected")).toBeInTheDocument();
      expect(dialog.queryByText("Shared")).toBeNull();
    });
  });

  it("holds nothing of the token in the query or mutation cache", async () => {
    sessionsApi.start.mockResolvedValue(started());
    const { client } = show();
    await clickNew();
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(
      await dialog.findByRole("checkbox", { name: /Service 1/ }),
    );
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    await screen.findByLabelText("The session's token");
    const held = JSON.stringify([
      client
        .getQueryCache()
        .getAll()
        .map((query) => query.state.data),
      client
        .getMutationCache()
        .getAll()
        .map((mutation) => [mutation.state.data, mutation.state.variables]),
    ]);
    expect(held).not.toContain(TOKEN);
  });

  it("shows a taken name on the name field, read from the refusal's issue", async () => {
    sessionsApi.start.mockRejectedValue(
      new V2ApiError({
        status: 409,
        code: null,
        message: "the api's own sentence",
        details: [{ field: "name", issue: "name_taken", message: "Taken." }],
        requestId: "req-7",
      }),
    );
    const dialog = await openDialog();
    const name = dialog.getByLabelText(/^Name/);
    await userEvent.type(name, "release-bot");
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent(
      "An agent session on this vault that is not over already has this name. Use another.",
    );
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveAttribute("aria-describedby", alert.id);
    expect(dialog.getAllByRole("alert")).toHaveLength(1);
  });

  it("stays open on a refusal and says why in the API's words for a limit", async () => {
    sessionsApi.start.mockRejectedValue(
      refusal(409, "Your plan allows 5 live agent sessions."),
    );
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent("Your plan allows 5 live agent sessions.");
    expect(alert).toHaveTextContent("req-7");
    expect(screen.queryByLabelText("The session's token")).toBeNull();
  });

  it("says a service whose permission is not set gives the session nothing", async () => {
    servicesApi.list.mockResolvedValue(
      page([
        service(1, {
          permissionSummary: { service: null, allow: 0, ask: 0, never: 0 },
        }),
      ]),
    );
    const dialog = await openDialog();
    expect(
      dialog.getByRole("link", { name: /Set its permission/ }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services/svc1");
  });

  it("with no service in the vault, says to add one first", async () => {
    servicesApi.list.mockResolvedValue(page<Service>([]));
    show();
    await clickNew();
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      await dialog.findByText(/This vault has no services yet/),
    ).toBeInTheDocument();
    expect(
      dialog.getByRole("button", { name: "Start session" }),
    ).toBeDisabled();
  });
});
