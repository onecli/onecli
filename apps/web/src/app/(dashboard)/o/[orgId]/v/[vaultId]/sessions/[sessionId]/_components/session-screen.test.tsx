// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AccessRequest,
  AccessRequestListQuery,
} from "@/lib/api/v2-access-requests";
import type {
  AgentSession,
  ChangeAgentSession,
  StartAgentSession,
  StartedAgentSession,
} from "@/lib/api/v2-agent-sessions";
import type { App } from "@/lib/api/v2-apps";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";
import { stubMatchMedia } from "@/test/match-media";

// The address the screen reads and moves. Its two ways to move are kept
// apart: the router loads a page, the shallow pair moves in place.
const nav = await vi.hoisted(async () =>
  (await import("@/test/url-stand-in")).urlStandIn(),
);
vi.mock("next/navigation", async () =>
  (await import("@/test/url-stand-in")).navigationOf(
    nav,
    "/o/o1/v/v1/sessions/s1",
  ),
);
vi.mock("@/lib/shallow-url", async () =>
  (await import("@/test/url-stand-in")).shallowUrlOf(nav),
);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const sessionsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<AgentSession>>(),
  start: vi.fn<(body: StartAgentSession) => Promise<StartedAgentSession>>(),
  change:
    vi.fn<(id: string, body: ChangeAgentSession) => Promise<AgentSession>>(),
  end: vi.fn<(id: string) => Promise<void>>(),
  addService: vi.fn<(id: string, serviceId: string) => Promise<void>>(),
  removeService: vi.fn<(id: string, serviceId: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-agent-sessions", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-agent-sessions")>()),
  ...sessionsApi,
}));
const accessApi = vi.hoisted(() => ({
  list: vi.fn<
    (query: AccessRequestListQuery) => Promise<V2Page<AccessRequest>>
  >(),
  get: vi.fn(),
  answer: vi.fn(),
}));
vi.mock("@/lib/api/v2-access-requests", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-access-requests")>()),
  ...accessApi,
}));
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
vi.mock("@/lib/api/v2-vaults", () => ({ get: vi.fn() }));
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: vi.fn(
    async (): Promise<V2Page<App>> => ({ data: [], nextCursor: null }),
  ),
}));
// The activity list has its own tests: here, only whose it shows.
vi.mock("@/lib/screens/activity/activity-log", () => ({
  ActivityLog: (props: { vaultId: string; fixedSession: string }) => (
    <p>
      activity of {props.fixedSession} on {props.vaultId}
    </p>
  ),
}));
// The demo sandbox's line has its own tests, which hold that it calls
// `onEnded` once the sandbox is ended. Here it is a stand-in that only a
// test asking for it draws, so the screen's answer to `onEnded` is held.
const demoNote = vi.hoisted(() => ({ shown: false }));
vi.mock("@private/demo-sandbox-note", () => ({
  DemoSandboxNote: (props: { onEnded: () => void }) =>
    demoNote.shown ? (
      <button type="button" onClick={props.onEnded}>
        the sandbox ended
      </button>
    ) : null,
}));

const { SessionScreen } = await import("./session-screen");
const { sessionTabFrom } = await import("./session-tab-words");
const { lastUsedFact } = await import("@/lib/screens/sessions/session-words");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aSession, anAccessRequest } =
  await import("@/lib/screens/sessions/session-fixtures");
const { toast } = await import("sonner");

const service = (
  id: string,
  name: string,
  over: Partial<Service> = {},
): Service => aService({ id, name, ...over });

const page = <T,>(data: T[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

const refusal = (status: number, message = "from the api") =>
  new V2ApiError({
    status,
    code: null,
    message,
    details: [],
    requestId: "req-7",
  });

const show = (search = "", vaultId = "v1") => {
  nav.start(search);
  return render(
    <QueryClientProvider
      client={
        // The session read tries a server error once more, by its own
        // rule: at once here.
        new QueryClient({
          defaultOptions: { queries: { retry: false, retryDelay: 0 } },
        })
      }
    >
      <SessionScreen orgId="o1" vaultId={vaultId} sessionId="s1" />
    </QueryClientProvider>,
  );
};

const ENDED = aSession({
  status: "ended",
  endedAt: "2026-11-20T10:00:00.000Z",
});

beforeEach(() => {
  stubMatchMedia();
  demoNote.shown = false;
  sharedSeam.options = [];
  sharedSeam.failed = false;
  sharedSeam.canOpen = false;
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  for (const fn of Object.values(sessionsApi)) fn.mockReset();
  sessionsApi.get.mockResolvedValue(aSession());
  accessApi.list.mockReset().mockResolvedValue(page<AccessRequest>([]));
  servicesApi.list
    .mockReset()
    .mockResolvedValue(
      page([
        service("svc1", "Stripe test key"),
        service("svc2", "GitHub", { kind: "app", app: "github" }),
        service("svc3", "Linear key"),
      ]),
    );
  nav.reset();
  vi.mocked(toast.success).mockReset();
});

describe("one agent session", () => {
  it("shows its name, state, vault, who started it and how", async () => {
    show();
    expect(
      await screen.findByRole("heading", { level: 1, name: "qa-7f3a" }),
    ).toBeInTheDocument();
    expect(sessionsApi.get).toHaveBeenCalledWith("s1");
    expect(screen.getByText("Live until someone ends it.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Engineering" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1",
    );
    expect(
      screen.getByText("Started by Dana Levi, in the dashboard"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Agent sessions" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/sessions");
  });

  // /o/o1/v/<another vault>/sessions/s1, typed by hand: the session is
  // real and the person may read it, but it is not on that vault.
  it("is Not found under a vault the session is not on", async () => {
    show("", "v9");
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
    expect(screen.queryByText("qa-7f3a")).toBeNull();
  });

  it("a read that fails for another reason says so, with the request's id and a way to try again", async () => {
    sessionsApi.get.mockRejectedValue(refusal(500));
    show();
    expect(
      await screen.findByText("Could not load this session"),
    ).toBeInTheDocument();
    expect(screen.getByText(/req-7/)).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Not found" })).toBeNull();
    sessionsApi.get.mockResolvedValue(aSession());
    await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
    expect(
      await screen.findByRole("heading", { level: 1, name: "qa-7f3a" }),
    ).toBeInTheDocument();
  });

  // Ending stops the token, not the key that can make another.
  it("End says what ending does not stop, for a session a key started", async () => {
    sessionsApi.get.mockResolvedValue(
      aSession({
        startedBy: {
          via: "key",
          person: "Dana Levi",
          keyName: "CI key",
          yourKey: null,
          identity: null,
        },
      }),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "End session" }),
    );
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      "It was started with Dana Levi's key “CI key”. Whoever holds that key can start another session. To stop that, revoke the key.",
    );
  });

  it("End says nothing of a key for a session started here (control)", async () => {
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "End session" }),
    );
    expect(await screen.findByRole("alertdialog")).not.toHaveTextContent(/key/);
  });

  it("is Not found for a session the API will not answer for", async () => {
    sessionsApi.get.mockRejectedValue(refusal(404));
    show();
    expect(
      await screen.findByRole("heading", { name: "Not found" }),
    ).toBeInTheDocument();
  });

  it("draws a name an agent wrote as text, never as markup", async () => {
    sessionsApi.get.mockResolvedValue(
      aSession({ name: '<img src=x onerror="alert(1)">' }),
    );
    show();
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: '<img src=x onerror="alert(1)">',
      }),
    ).toBeInTheDocument();
    expect(document.querySelector("img[src='x']")).toBeNull();
  });

  it("a live session with no end offers End and Change end, which starts on When I end it", async () => {
    show();
    await screen.findByRole("heading", { level: 1 });
    expect(
      screen.getByRole("button", { name: "End session" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start again" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Change end" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("combobox", { name: "New end" })).toHaveTextContent(
      "When I end it",
    );
  });

  // The field starts on the end the session has: Save alone must never
  // cut a long session short.
  it("Change end starts on the session's own end, and Save alone changes nothing", async () => {
    const dated = aSession({ expiresAt: "2099-01-01T12:00:00.000Z" });
    sessionsApi.get.mockResolvedValue(dated);
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Change end" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByRole("heading", { name: "Change end of qa-7f3a" }),
    ).toBeInTheDocument();
    expect(dialog.getByRole("combobox", { name: "New end" })).toHaveTextContent(
      "On a date",
    );
    expect(dialog.getByLabelText("The day it ends")).toHaveValue("2099-01-01");
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(sessionsApi.change).not.toHaveBeenCalled();
  });

  it("a new end that the person chose is sent alone", async () => {
    const dated = aSession({ expiresAt: "2099-01-01T12:00:00.000Z" });
    sessionsApi.get.mockResolvedValue(dated);
    sessionsApi.change.mockResolvedValue(dated);
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Change end" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(dialog.getByRole("combobox", { name: "New end" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "In 7 days" }),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(sessionsApi.change.mock.calls).toEqual([
        ["s1", { expiresIn: 7 * 24 * 60 * 60 }],
      ]),
    );
  });

  it("End asks first, then ends it", async () => {
    sessionsApi.end.mockResolvedValue();
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "End session" }),
    );
    const dialog = within(await screen.findByRole("alertdialog"));
    expect(sessionsApi.end).not.toHaveBeenCalled();
    await userEvent.click(dialog.getByRole("button", { name: "End session" }));
    await waitFor(() => expect(sessionsApi.end.mock.calls).toEqual([["s1"]]));
  });

  // The sandbox took its session with it: this page would be Not found.
  // A real navigation, and a replace, so Back does not return to it.
  it("goes to the vault's sessions, in place of this page, once the demo sandbox ends", async () => {
    demoNote.shown = true;
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "the sandbox ended" }),
    );
    expect(nav.router.replace.mock.calls).toEqual([["/o/o1/v/v1/sessions"]]);
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.shallow.push).not.toHaveBeenCalled();
    expect(nav.shallow.replace).not.toHaveBeenCalled();
  });

  it("renames in place: the pencil opens a field, Enter saves the trimmed name", async () => {
    sessionsApi.change.mockResolvedValue(aSession({ name: "release-bot" }));
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Rename qa-7f3a" }),
    );
    const field = screen.getByRole("textbox", { name: "Session name" });
    await userEvent.clear(field);
    await userEvent.type(field, "  release-bot {Enter}");
    await waitFor(() =>
      expect(sessionsApi.change.mock.calls).toEqual([
        ["s1", { name: "release-bot" }],
      ]),
    );
    expect(
      await screen.findByRole("heading", { level: 1, name: "release-bot" }),
    ).toBeInTheDocument();
  });

  it("refuses an empty name in the field, and sends nothing", async () => {
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Rename qa-7f3a" }),
    );
    await userEvent.clear(
      screen.getByRole("textbox", { name: "Session name" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Give the session a name.",
    );
    expect(sessionsApi.change).not.toHaveBeenCalled();
  });

  it("says a name is taken under the field, read from the refusal's issue", async () => {
    sessionsApi.change.mockRejectedValue(
      new V2ApiError({
        status: 409,
        code: null,
        message: "the api's own sentence",
        details: [{ field: "name", issue: "name_taken", message: "Taken." }],
        requestId: "req-7",
      }),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Rename qa-7f3a" }),
    );
    const field = screen.getByRole("textbox", { name: "Session name" });
    await userEvent.clear(field);
    await userEvent.type(field, "release-bot");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "An agent session on this vault that is not over already has this name. Use another.",
    );
    expect(field).toHaveAttribute("aria-invalid", "true");
  });

  it("Escape leaves the name as it was", async () => {
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Rename qa-7f3a" }),
    );
    await userEvent.type(
      screen.getByRole("textbox", { name: "Session name" }),
      "x{Escape}",
    );
    expect(
      screen.getByRole("heading", { level: 1, name: "qa-7f3a" }),
    ).toBeInTheDocument();
    expect(sessionsApi.change).not.toHaveBeenCalled();
  });
});

describe("a paused session", () => {
  const PAUSED = aSession({
    status: "paused",
    expiresAt: "2026-12-20T10:00:00.000Z",
  });

  it("says Paused and why, in the API's words, with the starter's name", async () => {
    sessionsApi.get.mockResolvedValue(PAUSED);
    show();
    await screen.findByRole("heading", { level: 1, name: "qa-7f3a" });
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Paused: Dana Levi can no longer use this vault. It works again when they can.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/^Ends /)).toBeInTheDocument();
    expect(screen.queryByText(/^Live/)).toBeNull();
  });

  it("names nobody when the account that started it is gone", async () => {
    sessionsApi.get.mockResolvedValue({
      ...PAUSED,
      startedBy: { ...PAUSED.startedBy, person: null },
    });
    show();
    expect(
      await screen.findByText(
        "Paused: the person who started it can no longer use this vault. It works again when they can.",
      ),
    ).toBeInTheDocument();
  });

  it("still offers Rename, Change end, End and Add service", async () => {
    sessionsApi.get.mockResolvedValue(PAUSED);
    show();
    await screen.findByRole("heading", { level: 1, name: "qa-7f3a" });
    for (const name of [
      "End session",
      "Change end",
      "Rename qa-7f3a",
      "Add service",
    ])
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start again" })).toBeNull();
  });
});

describe("a session that is over", () => {
  it("one whose end date passed says Expired and when, and offers Start again", async () => {
    sessionsApi.get.mockResolvedValue(
      aSession({ status: "expired", expiresAt: "2026-11-20T10:00:00.000Z" }),
    );
    show();
    await screen.findByRole("heading", { level: 1, name: "qa-7f3a" });
    expect(screen.getByText("Expired")).toBeInTheDocument();
    expect(screen.getByText(/^Expired .*2026.*\.$/)).toBeInTheDocument();
    expect(screen.queryByText(/^Ended/)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Start again" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "End session" })).toBeNull();
  });

  it("says when it ended, and offers Start again and nothing that changes it", async () => {
    sessionsApi.get.mockResolvedValue(ENDED);
    show();
    await screen.findByRole("heading", { level: 1, name: "qa-7f3a" });
    expect(screen.getByText(/^Ended /)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Start again" }),
    ).toBeInTheDocument();
    for (const name of [
      "End session",
      "Change end",
      "Rename qa-7f3a",
      "Add service",
    ])
      expect(screen.queryByRole("button", { name })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Take .* away/ })).toBeNull();
    // Nothing waits on a person for a session that is over.
    expect(accessApi.list).not.toHaveBeenCalledWith(
      expect.objectContaining({ status: "pending" }),
    );
  });

  it("Start again opens the dialog filled from it: its name, and its services ticked", async () => {
    sessionsApi.get.mockResolvedValue(ENDED);
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Start again" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByRole("heading", { name: "Start again" }),
    ).toBeInTheDocument();
    expect(dialog.getByLabelText(/^Name/)).toHaveValue("qa-7f3a");
    expect(
      await dialog.findByRole("checkbox", { name: /Stripe test key/ }),
    ).toBeChecked();
    expect(dialog.getByRole("checkbox", { name: /GitHub/ })).toBeChecked();
    expect(
      dialog.getByRole("checkbox", { name: /Linear key/ }),
    ).not.toBeChecked();
    // A new session is made: the old one is not touched.
    expect(sessionsApi.change).not.toHaveBeenCalled();
  });

  it("says which of its services the vault no longer has, and leaves it out", async () => {
    sessionsApi.get.mockResolvedValue(ENDED);
    servicesApi.list.mockResolvedValue(
      page([service("svc1", "Stripe test key")]),
    );
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Start again" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      await dialog.findByText(
        "GitHub is no longer in this vault, so it is left out.",
      ),
    ).toBeInTheDocument();
    expect(dialog.getByText("1 of 1 selected")).toBeInTheDocument();
  });

  it("ticks the password manager it read from, when that is still paired, and sends it again", async () => {
    sessionsApi.get.mockResolvedValue({
      ...ENDED,
      services: [
        ...ENDED.services,
        {
          id: "src1",
          name: "Bitwarden",
          kind: "source",
          app: null,
          shared: false,
        },
      ],
    });
    sessionsApi.start.mockResolvedValue({
      ...aSession(),
      token: "oc_agent_x",
      gateway: { address: "gw.test:10255", scheme: "http" },
    });
    sourcesApi.list.mockResolvedValueOnce({
      data: [
        {
          id: "src1",
          provider: "bitwarden",
          sessionsCanList: true,
          name: null,
          status: "paired",
          lastConnectedAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Start again" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      await dialog.findByRole("checkbox", {
        name: "Bitwarden: every login it holds",
      }),
    ).toBeChecked();
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    await waitFor(() =>
      expect(sessionsApi.start.mock.calls[0]?.[0]).toMatchObject({
        sourceIds: ["src1"],
      }),
    );
  });

  // An upgraded session lists every password manager its vault had, one a
  // session cannot be started with among them (`sessionsCanList` false).
  // Start again must not send that one: the person ticked nothing, and
  // the API would refuse the start.
  it("leaves out a password manager a session cannot list, and still sends the one it can", async () => {
    sessionsApi.get.mockResolvedValue({
      ...ENDED,
      services: [
        ...ENDED.services,
        {
          id: "src1",
          name: "Bitwarden",
          kind: "source",
          app: null,
          shared: false,
        },
        {
          id: "src2",
          name: "1Password",
          kind: "source",
          app: null,
          shared: false,
        },
      ],
    });
    sessionsApi.start.mockResolvedValue({
      ...aSession(),
      token: ["oc", "agent", "x"].join("_"),
      gateway: { address: "gw.test:10255", scheme: "http" },
    });
    sourcesApi.list.mockResolvedValueOnce({
      data: [
        {
          id: "src1",
          provider: "bitwarden",
          sessionsCanList: true,
          name: null,
          status: "paired",
          lastConnectedAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
        {
          id: "src2",
          provider: "onepassword",
          sessionsCanList: false,
          name: null,
          status: "paired",
          lastConnectedAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Start again" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      await dialog.findByRole("checkbox", {
        name: "Bitwarden: every login it holds",
      }),
    ).toBeChecked();
    expect(dialog.queryByRole("checkbox", { name: /1Password/ })).toBeNull();
    expect(
      dialog.getByText(/used through keys that point at it/),
    ).toBeInTheDocument();
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    await waitFor(() => expect(sessionsApi.start).toHaveBeenCalledTimes(1));
    expect(sessionsApi.start.mock.calls[0]?.[0]).toMatchObject({
      sourceIds: ["src1"],
    });
  });

  // The dialog lists only what is paired now. A password manager the old
  // session read from and that was unpaired since has no row to untick, so
  // it must not ride along: the API answers 404 for its id.
  it("leaves out the password manager it read from once that is paired no more", async () => {
    sessionsApi.get.mockResolvedValue({
      ...ENDED,
      services: [
        ...ENDED.services,
        {
          id: "src1",
          name: "Bitwarden",
          kind: "source",
          app: null,
          shared: false,
        },
      ],
    });
    sessionsApi.start.mockResolvedValue({
      ...aSession(),
      token: ["oc", "agent", "x"].join("_"),
      gateway: { address: "gw.test:10255", scheme: "http" },
    });
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Start again" }),
    );
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      await dialog.findByRole("checkbox", { name: /Stripe test key/ }),
    ).toBeChecked();
    expect(dialog.queryByRole("checkbox", { name: /Bitwarden/ })).toBeNull();
    await userEvent.click(
      dialog.getByRole("button", { name: "Start session" }),
    );
    await waitFor(() => expect(sessionsApi.start).toHaveBeenCalledTimes(1));
    expect(sessionsApi.start.mock.calls[0]?.[0]).not.toHaveProperty(
      "sourceIds",
    );
  });
});

describe("Start again with one of the organization's shared services", () => {
  const SHARED = {
    id: "sh1",
    kind: "llm_key",
    name: "Team Anthropic key",
    app: "anthropic",
    shared: true,
  } as const;
  const option = (usable: boolean) => ({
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
    shared: { usable },
  });
  const openAgain = async () => {
    sessionsApi.get.mockResolvedValue({
      ...ENDED,
      services: [...ENDED.services, SHARED],
    });
    show();
    await userEvent.click(
      await screen.findByRole("button", { name: "Start again" }),
    );
    return within(await screen.findByRole("dialog"));
  };

  it("ticks it again: it is not the vault's own, and it is not gone", async () => {
    sharedSeam.options = [option(true)];
    const dialog = await openAgain();
    expect(
      await dialog.findByRole("checkbox", { name: /Team Anthropic key/ }),
    ).toBeChecked();
    expect(dialog.queryByText(/no longer in this vault/)).toBeNull();
    expect(dialog.queryByText(/cannot be given to a session now/)).toBeNull();
  });

  it("says it cannot be given now when it is there but not usable, never that it left the vault", async () => {
    sharedSeam.options = [option(false)];
    const dialog = await openAgain();
    expect(
      await dialog.findByText(
        "Team Anthropic key cannot be given to a session now, so it is left out.",
      ),
    ).toBeInTheDocument();
    expect(dialog.queryByText(/no longer in this vault/)).toBeNull();
    expect(
      dialog.getByRole("checkbox", { name: /Team Anthropic key/ }),
    ).not.toBeChecked();
  });

  it("says it is no longer in this vault once it is shared with it no more", async () => {
    sharedSeam.options = [];
    const dialog = await openAgain();
    expect(
      await dialog.findByText(
        "Team Anthropic key is no longer in this vault, so it is left out.",
      ),
    ).toBeInTheDocument();
  });
});

describe("a session's services", () => {
  const list = () =>
    within(screen.getByRole("list", { name: "What qa-7f3a may use" }));

  it("lists what it may use, each a link to its service with what agents may do", async () => {
    show();
    await screen.findByRole("heading", { level: 1 });
    expect(
      await list().findByRole("link", { name: "Stripe test key" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services/svc1");
    expect(list().getAllByRole("listitem")).toHaveLength(2);
    expect(await list().findAllByText("Always allowed")).toHaveLength(2);
  });

  describe("with one of the organization's shared services", () => {
    const SHARED = {
      id: "sh1",
      kind: "llm_key",
      name: "Team Anthropic key",
      app: "anthropic",
      shared: true,
    } as const;
    beforeEach(() => {
      sessionsApi.get.mockResolvedValue(
        aSession({ services: [...aSession().services, SHARED] }),
      );
      sharedSeam.options = [
        {
          id: "sh1",
          kind: "llm_key",
          app: "anthropic",
          name: "Team Anthropic key",
          state: "ready",
          permissionSummary: { service: "ask", allow: 0, ask: 0, never: 0 },
          shared: { usable: true },
        },
      ];
    });

    it("marks it Shared and, for a member, draws its name as text: no link that would be Not found", async () => {
      show();
      await screen.findByRole("heading", { level: 1 });
      const row = (await list().findByText("Team Anthropic key")).closest("li");
      if (!row) throw new Error("no row");
      expect(within(row).getByText("Shared")).toBeInTheDocument();
      expect(
        within(row).queryByRole("link", { name: "Team Anthropic key" }),
      ).toBeNull();
      // The vault's own service beside it still links to its page.
      expect(list().getByRole("link", { name: "GitHub" })).toHaveAttribute(
        "href",
        "/o/o1/v/v1/services/svc2",
      );
      expect(list().getAllByText("Shared")).toHaveLength(1);
    });

    it("links it to the organization's page for an admin or the owner", async () => {
      sharedSeam.canOpen = true;
      show();
      await screen.findByRole("heading", { level: 1 });
      expect(
        await list().findByRole("link", { name: "Team Anthropic key" }),
      ).toHaveAttribute("href", "/o/o1/settings/shared-services/sh1");
    });

    it("can still be taken away from the session, by its own id", async () => {
      sessionsApi.removeService.mockResolvedValue();
      show();
      await screen.findByRole("heading", { level: 1 });
      await userEvent.click(
        await list().findByRole("button", {
          name: "Take Team Anthropic key away from qa-7f3a",
        }),
      );
      await waitFor(() =>
        expect(sessionsApi.removeService.mock.calls).toEqual([["s1", "sh1"]]),
      );
    });
  });

  it("says a service whose permission is not set gives the session nothing", async () => {
    servicesApi.list.mockResolvedValue(
      page([
        service("svc1", "Stripe test key", {
          permissionSummary: { service: null, allow: 0, ask: 0, never: 0 },
        }),
        service("svc2", "GitHub", { kind: "app", app: "github" }),
      ]),
    );
    show();
    await screen.findByRole("heading", { level: 1 });
    expect(
      await list().findByText(/so a session gets nothing from it/),
    ).toBeInTheDocument();
    expect(
      list().getByRole("link", { name: /Set its permission/ }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services/svc1");
  });

  it("takes one away", async () => {
    sessionsApi.removeService.mockResolvedValue();
    show();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Take GitHub away from qa-7f3a",
      }),
    );
    await waitFor(() =>
      expect(sessionsApi.removeService.mock.calls).toEqual([["s1", "svc2"]]),
    );
  });

  it("says why a service could not be taken away, on its row", async () => {
    sessionsApi.removeService.mockRejectedValue(refusal(409));
    show();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(
      await screen.findByRole("button", {
        name: "Take GitHub away from qa-7f3a",
      }),
    );
    expect(await list().findByRole("alert")).toHaveTextContent(
      "This session is over, so nothing can be taken from it.",
    );
  });

  it("Add service offers only what it does not have yet, and adds what is ticked", async () => {
    sessionsApi.addService.mockResolvedValue();
    show();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Add service" }));
    const dialog = within(await screen.findByRole("dialog"));
    const linear = await dialog.findByRole("checkbox", { name: /Linear key/ });
    expect(dialog.queryByRole("checkbox", { name: /Stripe/ })).toBeNull();
    expect(dialog.queryByRole("checkbox", { name: /GitHub/ })).toBeNull();
    await userEvent.click(linear);
    await userEvent.click(dialog.getByRole("button", { name: /^Add/ }));
    await waitFor(() =>
      expect(sessionsApi.addService.mock.calls).toEqual([["s1", "svc3"]]),
    );
  });

  it("Add service lists a paired password manager the session does not read from, and gives it by its id", async () => {
    sessionsApi.addService.mockResolvedValue();
    sourcesApi.list.mockResolvedValueOnce({
      data: [
        {
          id: "src1",
          provider: "bitwarden",
          sessionsCanList: true,
          name: null,
          status: "paired",
          lastConnectedAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
    show();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Add service" }));
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(
      await dialog.findByRole("checkbox", {
        name: "Bitwarden: every login it holds",
      }),
    );
    await userEvent.click(dialog.getByRole("button", { name: /^Add/ }));
    await waitFor(() =>
      expect(sessionsApi.addService.mock.calls).toEqual([["s1", "src1"]]),
    );
  });

  // Every upgraded session lists the password managers its vault had,
  // one a session cannot list among them. Its page still draws, with that
  // one among its services.
  it("a session that lists a password manager no session can list still draws, with it among its services", async () => {
    sessionsApi.get.mockResolvedValue(
      aSession({
        services: [
          ...aSession().services,
          {
            id: "src2",
            name: "1Password",
            kind: "source",
            app: null,
            shared: false,
          },
        ],
      }),
    );
    show();
    await screen.findByRole("heading", { level: 1 });
    expect(await screen.findByText("1Password")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // A list read before the API's answer changed still says 1Password can
  // be listed. The server refuses it. Its sentence is shown, once, at the
  // list, and the list is read again. The new list no longer offers it, so
  // its tick goes with its row and nothing is left to send.
  it("Add service shows the API's sentence at the password managers when it refuses one that was ticked, and drops it once the list says so", async () => {
    const STALE = {
      id: "src2",
      provider: "onepassword",
      sessionsCanList: true,
      name: null,
      status: "paired",
      lastConnectedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    sourcesApi.list.mockResolvedValueOnce({
      data: [STALE],
      nextCursor: null,
    });
    sessionsApi.addService.mockRejectedValue(
      new V2ApiError({
        status: 422,
        code: "validation_failed",
        message:
          "1Password is used through keys that point at it, so an agent session cannot list it.",
        details: [
          { field: "sources", issue: "source_not_listable", message: "no" },
        ],
        requestId: null,
      }),
    );
    show();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Add service" }));
    const dialog = within(await screen.findByRole("dialog"));
    await userEvent.click(
      await dialog.findByRole("checkbox", {
        name: "1Password: every login it holds",
      }),
    );
    const readsBefore = sourcesApi.list.mock.calls.length;
    await userEvent.click(dialog.getByRole("button", { name: /^Add/ }));
    const alerts = await dialog.findAllByRole("alert");
    expect(alerts).toHaveLength(1);
    expect(
      dialog.getByRole("group", { name: "Services" }),
    ).toHaveAccessibleDescription(
      "1Password is used through keys that point at it, so an agent session cannot list it.",
    );
    await waitFor(() =>
      expect(sourcesApi.list.mock.calls.length).toBe(readsBefore + 1),
    );
    // The list read again does not hold it: no row, and its tick is not
    // something Add can still send.
    await waitFor(() =>
      expect(dialog.queryByRole("checkbox", { name: /1Password/ })).toBeNull(),
    );
    expect(dialog.getByRole("button", { name: /^Add/ })).toBeDisabled();
    expect(sessionsApi.addService.mock.calls).toEqual([["s1", "src2"]]);
  });

  it("Add service does not offer a password manager no session can list", async () => {
    sourcesApi.list.mockResolvedValueOnce({
      data: [
        {
          id: "src2",
          provider: "onepassword",
          sessionsCanList: false,
          name: null,
          status: "paired",
          lastConnectedAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
    show();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Add service" }));
    const dialog = within(await screen.findByRole("dialog"));
    await dialog.findByRole("checkbox", { name: /Linear key/ });
    expect(sourcesApi.list).toHaveBeenCalled();
    expect(dialog.queryByText(/1Password/)).toBeNull();
    expect(dialog.queryByText("Password managers")).toBeNull();
  });

  // The session reads from it already: there is nothing more to give.
  it("Add service does not offer a password manager the session reads from already", async () => {
    sessionsApi.get.mockResolvedValue(
      aSession({
        services: [
          ...aSession().services,
          {
            id: "src1",
            name: "Bitwarden",
            kind: "source",
            app: null,
            shared: false,
          },
        ],
      }),
    );
    sourcesApi.list.mockResolvedValueOnce({
      data: [
        {
          id: "src1",
          provider: "bitwarden",
          sessionsCanList: true,
          name: null,
          status: "paired",
          lastConnectedAt: null,
          createdAt: "2026-12-01T00:00:00.000Z",
        },
      ],
      nextCursor: null,
    });
    show();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(screen.getByRole("button", { name: "Add service" }));
    const dialog = within(await screen.findByRole("dialog"));
    // The rows are drawn once both lists are read.
    await dialog.findByRole("checkbox", { name: /Linear key/ });
    expect(sourcesApi.list).toHaveBeenCalled();
    expect(dialog.queryByRole("checkbox", { name: /Bitwarden/ })).toBeNull();
  });

  it("a live session with none says its token gives the agent nothing", async () => {
    sessionsApi.get.mockResolvedValue(aSession({ services: [] }));
    show();
    expect(
      await screen.findByText("This session has no services"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Its token works, and gives the agent nothing. Add a service.",
      ),
    ).toBeInTheDocument();
    // No service of its own to draw a permission or a state for: the vault
    // is not read, live or not.
    expect(servicesApi.list).not.toHaveBeenCalled();
  });

  it("a session that is over with none says so in the past, and nothing of a token", async () => {
    sessionsApi.get.mockResolvedValue({ ...ENDED, services: [] });
    show();
    expect(
      await screen.findByText("This session had no services"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Its token works/)).toBeNull();
    // Nothing to draw a permission or a state for: the vault is not read.
    expect(servicesApi.list).not.toHaveBeenCalled();
  });

  // The vault's services are read for the permission and the state of the
  // session's own. A session that is over shows neither: up to ten pages
  // of the vault would be read for nothing on every open.
  it("does not read the vault's services for a session that is over", async () => {
    sessionsApi.get.mockResolvedValue(ENDED);
    show();
    await screen.findByRole("heading", { level: 1 });
    expect(await screen.findByText("Stripe test key")).toBeInTheDocument();
    expect(servicesApi.list).not.toHaveBeenCalled();
  });

  it("reads them for a live session that has some (control)", async () => {
    show();
    await screen.findByRole("heading", { level: 1 });
    expect(await screen.findByText("Stripe test key")).toBeInTheDocument();
    await waitFor(() => expect(servicesApi.list).toHaveBeenCalled());
    expect(servicesApi.list.mock.calls[0]?.[0]).toBe("v1");
  });

  // A paired password manager is not a service of the vault: no page of
  // its own to link to, and it is taken away like any other.
  it("draws a password manager it reads from as an External source, with no link, and takes it away by its id", async () => {
    sessionsApi.get.mockResolvedValue(
      aSession({
        services: [
          ...aSession().services,
          {
            id: "src1",
            kind: "source",
            name: "Bitwarden",
            app: null,
            shared: false,
          },
        ],
      }),
    );
    sessionsApi.removeService.mockResolvedValue();
    show();
    await screen.findByRole("heading", { level: 1 });
    const row = (await list().findByText("Bitwarden")).closest("li");
    if (!row) throw new Error("no row");
    expect(within(row).getByText("External source")).toBeInTheDocument();
    expect(within(row).queryByRole("link")).toBeNull();
    expect(list().getAllByText("External source")).toHaveLength(1);
    await userEvent.click(
      within(row).getByRole("button", {
        name: "Take Bitwarden away from qa-7f3a",
      }),
    );
    await waitFor(() =>
      expect(sessionsApi.removeService.mock.calls).toEqual([["s1", "src1"]]),
    );
  });

  describe("Add service, refused", () => {
    /** Ticks Linear key then Notion key, and presses Add. */
    const addTwo = async () => {
      servicesApi.list.mockResolvedValue(
        page([
          service("svc1", "Stripe test key"),
          service("svc2", "GitHub", { kind: "app", app: "github" }),
          service("svc3", "Linear key"),
          service("svc4", "Notion key"),
        ]),
      );
      show();
      await screen.findByRole("heading", { level: 1 });
      await userEvent.click(
        screen.getByRole("button", { name: "Add service" }),
      );
      const dialog = within(await screen.findByRole("dialog"));
      await userEvent.click(
        await dialog.findByRole("checkbox", { name: /Linear key/ }),
      );
      await userEvent.click(
        dialog.getByRole("checkbox", { name: /Notion key/ }),
      );
      await userEvent.click(dialog.getByRole("button", { name: /^Add/ }));
      return dialog;
    };

    it.each([
      [409, "This session is over, so nothing can be added to it."],
      [404, "That service is no longer in this vault, or the session is gone."],
      [500, "Could not add the service. Try again."],
    ])(
      "a %i says why in the dialog, which stays open",
      async (status, words) => {
        sessionsApi.addService.mockRejectedValue(refusal(status));
        const dialog = await addTwo();
        const alert = await dialog.findByRole("alert");
        expect(alert).toHaveTextContent(words);
        expect(alert).toHaveTextContent("req-7");
        // It stopped at the refusal: the second was never asked for.
        expect(sessionsApi.addService.mock.calls).toEqual([["s1", "svc3"]]);
        expect(screen.getByRole("dialog")).toBeInTheDocument();
      },
    );

    it("one refusal names itself: what landed before it is unticked, the refused one stays ticked", async () => {
      sessionsApi.addService
        .mockResolvedValueOnce()
        .mockRejectedValueOnce(refusal(404));
      const dialog = await addTwo();
      await dialog.findByRole("alert");
      expect(sessionsApi.addService.mock.calls).toEqual([
        ["s1", "svc3"],
        ["s1", "svc4"],
      ]);
      expect(
        dialog.getByRole("checkbox", { name: /Linear key/ }),
      ).not.toBeChecked();
      expect(
        dialog.getByRole("checkbox", { name: /Notion key/ }),
      ).toBeChecked();
    });
  });
});

describe("a session's other tabs", () => {
  it("a tab is its own history entry", async () => {
    show();
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(screen.getByRole("tab", { name: "Asked for" }));
    expect(nav.shallow.push.mock.calls).toEqual([
      ["/o/o1/v/v1/sessions/s1?tab=asked"],
    ]);
    expect(nav.shallow.replace).not.toHaveBeenCalled();
    // In place: a navigation would fetch the page's server render again.
    expect(nav.router.push).not.toHaveBeenCalled();
    expect(nav.router.replace).not.toHaveBeenCalled();
  });

  it("the first tab's address is bare", async () => {
    show("?tab=asked");
    await screen.findByRole("heading", { level: 1 });
    await userEvent.click(screen.getByRole("tab", { name: "Services" }));
    expect(nav.shallow.push.mock.calls).toEqual([["/o/o1/v/v1/sessions/s1"]]);
    expect(nav.router.push).not.toHaveBeenCalled();
  });

  it("Asked for lists every request with its answer, the reason as text", async () => {
    accessApi.list.mockImplementation(async (query) =>
      query.status === "pending"
        ? page<AccessRequest>([])
        : page([
            anAccessRequest({ id: "r1", status: "allowed" }),
            anAccessRequest({
              id: "r2",
              status: "denied",
              kind: "time",
              service: null,
              wanted: null,
              moreSeconds: 3600,
              reason: "<b>more</b>",
            }),
          ]),
    );
    show("?tab=asked");
    const table = within(await screen.findByRole("table"));
    expect(table.getByText("to use GitHub")).toBeInTheDocument();
    expect(table.getByText("for 1 hour more")).toBeInTheDocument();
    expect(table.getByText("Allowed")).toBeInTheDocument();
    expect(table.getByText("Denied")).toBeInTheDocument();
    expect(table.getByText("“<b>more</b>”")).toBeInTheDocument();
    expect(accessApi.list).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: "s1" }),
    );
  });

  it("a link that names a request opens Asked for, and shows what waits above the tabs", async () => {
    accessApi.list.mockResolvedValue(page([anAccessRequest({ id: "r1" })]));
    show("?request=r1");
    await screen.findByRole("heading", { level: 1 });
    expect(screen.getByRole("tab", { name: "Asked for" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const waiting = within(
      await screen.findByRole("region", {
        name: "Access requests waiting on you",
      }),
    );
    expect(waiting.getByRole("listitem")).toHaveAttribute(
      "aria-current",
      "true",
    );
    // On its own page the session's name is not a link to itself.
    expect(waiting.queryByRole("link", { name: "qa-7f3a" })).toBeNull();
  });

  it("Activity is this session's, on its vault", async () => {
    show("?tab=activity");
    expect(await screen.findByText("activity of s1 on v1")).toBeInTheDocument();
  });
});

describe("the session page's helpers", () => {
  it("reads the tab from the address, and a named request as Asked for", () => {
    expect(sessionTabFrom(null)).toBe("services");
    expect(sessionTabFrom("nope")).toBe("services");
    expect(sessionTabFrom("activity")).toBe("activity");
    expect(sessionTabFrom(null, "r1")).toBe("asked");
    expect(sessionTabFrom("activity", "r1")).toBe("activity");
  });

  it("leaves out a fact with nothing to say", () => {
    expect(lastUsedFact(aSession({ status: "ended", lastUsedAt: null }))).toBe(
      "",
    );
    expect(lastUsedFact(aSession())).toBe("Never used");
  });
});
