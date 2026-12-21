// @vitest-environment jsdom
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityRow } from "@/lib/api/v2-activity";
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
import type { Device } from "@/lib/api/v2-devices";
import type {
  CreatedAuthKey,
  Machine,
  NewAuthKey,
  NewMachine,
} from "@/lib/api/v2-machines";
import type { Service } from "@/lib/api/v2-services";
import { aDevice } from "@/lib/account/devices/device-fixtures";
import { aMachine, anAuthKey } from "@/lib/screens/machines/machine-fixtures";
import { aService } from "@/lib/screens/services/service-fixtures";
import type { Vault } from "@/lib/api/v2-vaults";
import { stubMatchMedia } from "@/test/match-media";
import type { NewSessionVault } from "./new-session-vault";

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
  /** Still being read: no answer yet. */
  loading: false,
  /** Read to its end. False: it stopped with more left. */
  complete: true,
  canOpen: false,
}));
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: () => null,
  useSharedServiceOptions: () => ({
    data:
      sharedSeam.failed || sharedSeam.loading ? undefined : sharedSeam.options,
    isError: sharedSeam.failed,
    error: null,
    complete: !sharedSeam.failed && !sharedSeam.loading && sharedSeam.complete,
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
const devicesApi = vi.hoisted(() => ({
  listDevices: vi.fn<() => Promise<V2Page<Device>>>(),
}));
vi.mock("@/lib/api/v2-devices", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-devices")>()),
  ...devicesApi,
}));
const machinesApi = vi.hoisted(() => ({
  listOfVault:
    vi.fn<
      (vaultId: string, cursor?: string | null) => Promise<V2Page<Machine>>
    >(),
  create:
    vi.fn<
      (
        vaultId: string,
        machine: NewMachine,
        idempotencyKey: string,
      ) => Promise<Machine>
    >(),
  createAuthKey:
    vi.fn<(id: string, authKey: NewAuthKey) => Promise<CreatedAuthKey>>(),
}));
vi.mock("@/lib/api/v2-machines", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-machines")>()),
  ...machinesApi,
}));
const activityApi = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<ActivityRow>>>(),
}));
vi.mock("@/lib/api/v2-activity", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-activity")>()),
  ...activityApi,
}));

const { NewSessionDialog } = await import("./new-session-dialog");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aSession, aSessionSummary } =
  await import("@/lib/screens/sessions/session-fixtures");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

// Built from parts: a scanner reads the shape, not the word "planted".
const TOKEN = ["oc", "agent", "PLANTED-do-not-keep-0000000000"].join("_");
const AUTH_KEY = ["oc", "auth", "PLANTED-do-not-keep-0000000000"].join("_");

// Engineering, with the slug "engineering", which the person manages.
const ENGINEERING: NewSessionVault = aVault();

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

/** What a start answers: the session, and its token once. */
const started = (): StartedAgentSession => ({
  ...aSession({ id: "s5", name: "release-bot" }),
  token: TOKEN,
  gateway: { address: "gw.example.test:10255", scheme: "https" },
});

/** How many rows of the picker are ticked. */
const tickedIn = (dialog: ReturnType<typeof within>) =>
  dialog.queryAllByRole("checkbox", { checked: true }).length;

const page = <T,>(data: T[], nextCursor: string | null = null) => ({
  data,
  nextCursor,
});

/** The dialog is opened by a vault's Agent sessions page: this stands in
 *  for it. */
const Opener = ({ vault }: { vault: NewSessionVault }) => {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        New agent session
      </button>
      <NewSessionDialog
        orgId="o1"
        vault={vault}
        open={open}
        onOpenChange={setOpen}
      />
    </>
  );
};

const show = (vault: NewSessionVault = ENGINEERING) => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(
    <QueryClientProvider client={client}>
      <Opener vault={vault} />
    </QueryClientProvider>,
  );
  return { client, ...view };
};

/** Every value the query and mutation caches hold, as one string. */
const cached = (client: QueryClient) =>
  JSON.stringify([
    client
      .getQueryCache()
      .getAll()
      .map((query) => query.state.data),
    client
      .getMutationCache()
      .getAll()
      .map((mutation) => [mutation.state.data, mutation.state.variables]),
  ]);

/** The token or key is nowhere a page could keep it. */
const expectNotKept = (secret: string) => {
  expect(window.location.href).not.toContain(secret);
  for (const store of [window.localStorage, window.sessionStorage])
    expect(JSON.stringify({ ...store })).not.toContain(secret);
  for (const call of [...nav.pushUrl.mock.calls, ...nav.replaceUrl.mock.calls])
    expect(JSON.stringify(call)).not.toContain(secret);
};

beforeEach(() => {
  // jsdom has neither: the services list scrolls its active row into view.
  Element.prototype.scrollIntoView ??= () => {};
  Element.prototype.hasPointerCapture ??= () => false;
  stubMatchMedia();
  for (const fn of Object.values(sessionsApi)) fn.mockReset();
  sessionsApi.list.mockResolvedValue(page<AgentSessionSummary>([]));
  servicesApi.list
    .mockReset()
    .mockResolvedValue(page([service(1), service(2)]));
  vaultsApi.get.mockReset().mockResolvedValue(aVault());
  devicesApi.listDevices.mockReset().mockResolvedValue(page([aDevice()]));
  for (const fn of Object.values(machinesApi)) fn.mockReset();
  machinesApi.listOfVault.mockResolvedValue(page<Machine>([]));
  activityApi.list.mockReset().mockResolvedValue(page<ActivityRow>([]));
  nav.pushUrl.mockReset();
  nav.replaceUrl.mockReset();
  sharedSeam.options = [];
  sharedSeam.failed = false;
  sharedSeam.loading = false;
  sharedSeam.complete = true;
  sharedSeam.canOpen = false;
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const clickNew = async () => {
  await userEvent.click(
    screen.getByRole("button", { name: "New agent session" }),
  );
};

/** Opens the dialog and goes through one door. */
const openAt = async (
  door: RegExp,
  vault: NewSessionVault = ENGINEERING,
): Promise<ReturnType<typeof within> & { client: QueryClient }> => {
  const { client } = show(vault);
  await clickNew();
  const dialog = within(await screen.findByRole("dialog"));
  await userEvent.click(dialog.getByRole("button", { name: door }));
  return Object.assign(dialog, { client });
};

/** The field that holds a command. */
const command = (dialog: ReturnType<typeof within>) =>
  dialog.getByLabelText("The command to run");

/** The services field ("Claude Code can use"), once the services are
 *  read. */
const servicesField = (dialog: ReturnType<typeof within>) =>
  dialog.findByRole("button", { name: /can use/ });

describe("New agent session, where the agent runs", () => {
  it("opens on what OneCLI does, then the three ways in", async () => {
    show();
    await clickNew();
    const dialog = within(await screen.findByRole("dialog"));
    expect(
      dialog.getByRole("heading", { name: "New agent session" }),
    ).toBeInTheDocument();
    expect(
      dialog.getByText(
        "OneCLI adds your credentials on the way out. Your agent never sees them.",
      ),
    ).toBeInTheDocument();
    for (const door of [/^My computer/, /^A sandbox/, /^Manual/])
      expect(dialog.getByRole("button", { name: door })).toBeInTheDocument();
    // Nothing is made by looking.
    expect(sessionsApi.start).not.toHaveBeenCalled();
    expect(machinesApi.create).not.toHaveBeenCalled();
  });

  it("with no service in the vault, says to add one first", async () => {
    servicesApi.list.mockResolvedValue(page<Service>([]));
    show();
    await clickNew();
    const dialog = within(await screen.findByRole("dialog"));
    expect(await dialog.findByText("Add a service first")).toBeInTheDocument();
    expect(dialog.getByRole("link", { name: "Add service" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?new=1",
    );
    expect(dialog.queryByRole("button", { name: /^Manual/ })).toBeNull();
  });

  it("opened again while it still fades out, starts anew", async () => {
    // The way a browser runs the dialog's exit: it stays drawn until its
    // animation ends, which here it never does.
    const real = window.getComputedStyle;
    const spy = vi
      .spyOn(window, "getComputedStyle")
      .mockImplementation((element, pseudo) => {
        const style = real(element, pseudo);
        if (
          element.getAttribute("role") !== "dialog" ||
          element.getAttribute("data-state") !== "closed"
        )
          return style;
        return new Proxy(style, {
          get: (target, prop) =>
            prop === "animationName" ? "exit" : Reflect.get(target, prop),
        });
      });
    try {
      const dialog = await openAt(/^My computer/);
      await userEvent.click(dialog.getByRole("button", { name: "Done" }));
      expect(screen.getByRole("dialog", { hidden: true })).toHaveAttribute(
        "data-state",
        "closed",
      );
      // The page under it still takes the press, as in a browser.
      fireEvent.click(
        screen.getByRole("button", { name: "New agent session", hidden: true }),
      );
      expect(
        await screen.findByRole("heading", { name: "New agent session" }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("heading", { name: "On my computer" }),
      ).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("puts the keyboard on each step's title, and Back returns", async () => {
    const dialog = await openAt(/^My computer/);
    expect(
      dialog.getByRole("heading", { name: "On my computer" }),
    ).toHaveFocus();
    await userEvent.click(dialog.getByRole("button", { name: "Back" }));
    expect(
      dialog.getByRole("heading", { name: "New agent session" }),
    ).toHaveFocus();
  });
});

describe("My computer", () => {
  it("is one command for every service, and makes no token", async () => {
    const dialog = await openAt(/^My computer/);
    await waitFor(() =>
      expect(command(dialog)).toHaveValue(
        "onecli run --vault engineering -- claude",
      ),
    );
    expect(dialog.getByText("Claude Code can use")).toBeInTheDocument();
    // Signed in already: no setup lines, only the way to them.
    expect(dialog.queryByLabelText("Install the CLI")).toBeNull();
    expect(
      dialog.getByRole("button", {
        name: "New computer? Install and sign in first",
      }),
    ).toBeInTheDocument();
    expect(sessionsApi.start).not.toHaveBeenCalled();
  });

  it("starts the agent that was picked, Cursor by its own command", async () => {
    const dialog = await openAt(/^My computer/);
    await userEvent.click(dialog.getByRole("radio", { name: /Cursor/ }));
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering -- agent",
    );
  });

  it("names only the services left picked in the field's list", async () => {
    servicesApi.list.mockResolvedValue(
      page([
        service(1, { name: "stripe-test" }),
        service(2, { name: "Main GitHub", kind: "app", app: "github" }),
      ]),
    );
    const dialog = await openAt(/^My computer/);
    await userEvent.click(await servicesField(dialog));
    // Under the field, with the keyboard on the list.
    const picker = within(
      screen.getByRole("dialog", { name: "Choose services" }),
    );
    expect(picker.getByRole("listbox", { name: "Services" })).toHaveFocus();
    await userEvent.click(picker.getByRole("option", { name: /stripe-test/ }));
    // The name has a space: the app names it.
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering --services github -- claude",
    );
    // Escape closes the list alone, and the choice stays.
    await userEvent.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Choose services" }),
    ).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering --services github -- claude",
    );
  });

  it("takes a service out with its chip's x, and the command with it", async () => {
    servicesApi.list.mockResolvedValue(
      page([service(1, { name: "stripe" }), service(2, { name: "github" })]),
    );
    const dialog = await openAt(/^My computer/);
    await userEvent.click(
      await dialog.findByRole("button", { name: "Remove github" }),
    );
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering --services stripe -- claude",
    );
  });

  it("asks for a service, and gives no command, once every one is taken out", async () => {
    const dialog = await openAt(/^My computer/);
    await userEvent.click(
      await dialog.findByRole("button", { name: "Remove all" }),
    );
    expect(dialog.getByRole("alert")).toHaveTextContent(
      "Pick at least one service.",
    );
    expect(await servicesField(dialog)).toHaveAccessibleName(
      "Claude Code can use nothing",
    );
    expect(dialog.queryByLabelText("The command to run")).toBeNull();
  });

  it("labels the command of any other agent", async () => {
    const dialog = await openAt(/^My computer/);
    await userEvent.click(dialog.getByRole("radio", { name: /Other/ }));
    await userEvent.type(dialog.getByLabelText("Agent command"), "aider");
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering -- aider",
    );
  });

  it("with a shared service too, every one of the vault's own ticked names them alone", async () => {
    servicesApi.list.mockResolvedValue(page([service(1, { name: "stripe" })]));
    sharedSeam.options = [
      {
        id: "sh1",
        kind: "llm_key",
        app: "anthropic",
        name: "Team Anthropic key",
        state: "ready",
        permissionSummary: { service: "allow", allow: 0, ask: 0, never: 0 },
        shared: { usable: true },
      },
    ];
    const dialog = await openAt(/^My computer/);
    // Every one: the vault's own and the shared one.
    await waitFor(() =>
      expect(command(dialog)).toHaveValue(
        "onecli run --vault engineering -- claude",
      ),
    );
    await userEvent.click(await servicesField(dialog));
    const picker = within(
      screen.getByRole("dialog", { name: "Choose services" }),
    );
    const stripe = picker.getByRole("option", { name: /stripe/ });
    await userEvent.click(stripe);
    await userEvent.click(stripe);
    // Picked again, it is what was chosen: not the shared one with it.
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering --services stripe -- claude",
    );
    const team = picker.getByRole("option", { name: /Team Anthropic key/ });
    expect(team).toHaveAttribute("aria-checked", "false");
    // The shared one, picked, is every service again.
    await userEvent.click(team);
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering -- claude",
    );
    // Taken out, the vault's own are named alone.
    await userEvent.click(team);
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering --services stripe -- claude",
    );
  });

  // The shared list stopped at the most a session takes: every one
  // ticked names them, as "every service" would give the unshown ones.
  it("with the shared list cut short, every one ticked names them, and a shared one cannot be ticked", async () => {
    servicesApi.list.mockResolvedValue(
      page([service(1, { name: "stripe" }), service(2, { name: "github" })]),
    );
    sharedSeam.options = [
      {
        id: "sh1",
        kind: "llm_key",
        app: "anthropic",
        name: "Team Anthropic key",
        state: "ready",
        permissionSummary: { service: "allow", allow: 0, ask: 0, never: 0 },
        shared: { usable: true },
      },
    ];
    sharedSeam.complete = false;
    const dialog = await openAt(/^My computer/);
    await userEvent.click(await servicesField(dialog));
    const picker = within(
      screen.getByRole("dialog", { name: "Choose services" }),
    );
    const stripe = picker.getByRole("option", { name: /stripe/ });
    await userEvent.click(stripe);
    await userEvent.click(stripe);
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering --services stripe,github -- claude",
    );
    const team = picker.getByRole("option", { name: /Team Anthropic key/ });
    expect(team).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(team);
    expect(team).toHaveAttribute("aria-checked", "false");
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering --services stripe,github -- claude",
    );
  });

  // Untouched, the pick is not every service either: that would give the
  // shared ones past the cut. The vault's own that were shown are named.
  it("with the shared list cut short, starts at the vault's own, named in the command and the chips", async () => {
    servicesApi.list.mockResolvedValue(
      page([service(1, { name: "stripe" }), service(2, { name: "github" })]),
    );
    sharedSeam.options = [
      {
        id: "sh1",
        kind: "llm_key",
        app: "anthropic",
        name: "Team Anthropic key",
        state: "ready",
        permissionSummary: { service: "allow", allow: 0, ask: 0, never: 0 },
        shared: { usable: true },
      },
    ];
    sharedSeam.complete = false;
    const dialog = await openAt(/^My computer/);
    await waitFor(() =>
      expect(command(dialog)).toHaveValue(
        "onecli run --vault engineering --services stripe,github -- claude",
      ),
    );
    const field = await servicesField(dialog);
    expect(field).toHaveAccessibleName(/stripe, github$/);
    await userEvent.click(field);
    const picker = within(
      screen.getByRole("dialog", { name: "Choose services" }),
    );
    const team = picker.getByRole("option", { name: /Team Anthropic key/ });
    expect(team).toHaveAttribute("aria-checked", "false");
    expect(team).toHaveAttribute("aria-disabled", "true");
  });

  // The vault's own list stopped at the most a session takes: a service
  // past it could have a shown one's name, or be named like its id, so
  // the command names each by its id.
  it("with the vault's own list cut short, names each service by its id", async () => {
    servicesApi.list.mockResolvedValue(
      page(
        Array.from({ length: 501 }, (_, i) =>
          service(i + 1, i === 0 ? { name: "stripe" } : {}),
        ),
      ),
    );
    const dialog = await openAt(/^My computer/);
    await waitFor(() =>
      expect(command(dialog)).toHaveDisplayValue(
        /^onecli run --vault engineering --services svc1,svc2,svc3,.*,svc500 -- claude$/,
      ),
    );
    expect(command(dialog)).not.toHaveDisplayValue(/stripe/);
  });

  it("while the shared services are still read, waits to offer a pick and a command", async () => {
    servicesApi.list.mockResolvedValue(
      page([service(1, { name: "stripe" }), service(2, { name: "github" })]),
    );
    sharedSeam.loading = true;
    const dialog = await openAt(/^My computer/);
    await waitFor(() => expect(servicesApi.list).toHaveBeenCalled());
    expect(
      dialog.getByRole("status", { name: "Loading services" }),
    ).toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: /can use/ })).toBeNull();
    expect(
      dialog.getByRole("status", { name: "Loading the command" }),
    ).toBeInTheDocument();
    expect(dialog.queryByLabelText("The command to run")).toBeNull();
    expect(dialog.queryByText(/onecli run/)).toBeNull();
  });

  it("when the shared services cannot be read, names the vault's own: never ones nobody was shown", async () => {
    servicesApi.list.mockResolvedValue(page([service(1, { name: "stripe" })]));
    sharedSeam.failed = true;
    const dialog = await openAt(/^My computer/);
    await waitFor(() =>
      expect(command(dialog)).toHaveValue(
        "onecli run --vault engineering --services stripe -- claude",
      ),
    );
    expect(
      dialog.getByRole("button", { name: "Remove stripe" }),
    ).toBeInTheDocument();
    // The list says why it holds the vault's own alone.
    await userEvent.click(await servicesField(dialog));
    expect(
      within(screen.getByRole("dialog", { name: "Choose services" })).getByText(
        "Could not load the services shared with this vault.",
      ),
    ).toBeInTheDocument();
  });

  it("shows no command while the services are read: it would give every one", async () => {
    let answer: (value: ReturnType<typeof page<Service>>) => void = () => {};
    servicesApi.list.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    // Only the vault's own can be named, so the command names them.
    sharedSeam.failed = true;
    const dialog = await openAt(/^My computer/);
    expect(
      await dialog.findByRole("status", { name: "Loading the command" }),
    ).toBeInTheDocument();
    expect(dialog.queryByLabelText("The command to run")).toBeNull();
    expect(dialog.queryByText(/onecli run/)).toBeNull();
    answer(page([service(1, { name: "stripe" })]));
    await waitFor(() =>
      expect(command(dialog)).toHaveValue(
        "onecli run --vault engineering --services stripe -- claude",
      ),
    );
  });

  it("when the shared services cannot be read and the vault has none of its own, still offers every way in", async () => {
    servicesApi.list.mockResolvedValue(page<Service>([]));
    sharedSeam.failed = true;
    const dialog = await openAt(/^My computer/);
    expect(dialog.queryByText("Add a service first")).toBeNull();
    expect(dialog.getByText("Every service")).toBeInTheDocument();
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering -- claude",
    );
  });

  it("shows install and sign-in first on a computer that is not signed in", async () => {
    devicesApi.listDevices.mockResolvedValue(page<Device>([]));
    const dialog = await openAt(/^My computer/);
    expect(await dialog.findByLabelText("Install the CLI")).toBeInTheDocument();
    expect(dialog.getByText("Run your agent")).toBeInTheDocument();
  });

  it("reads as signed in when its devices cannot be read: the command is what everyone needs", async () => {
    devicesApi.listDevices.mockRejectedValue(refusal(404));
    const dialog = await openAt(/^My computer/);
    await waitFor(() => expect(devicesApi.listDevices).toHaveBeenCalled());
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering -- claude",
    );
    expect(dialog.queryByLabelText("Install the CLI")).toBeNull();
    expect(
      dialog.getByRole("button", {
        name: "New computer? Install and sign in first",
      }),
    ).toBeInTheDocument();
  });

  it("says so when the services cannot be read, and offers no command until they are", async () => {
    servicesApi.list.mockRejectedValue(refusal(403));
    const dialog = await openAt(/^My computer/);
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load this vault’s services.");
    expect(alert).toHaveTextContent("Request id: req-7");
    // It would give every service, ones nobody was shown too.
    expect(dialog.queryByLabelText("The command to run")).toBeNull();
    expect(dialog.queryByText(/onecli run/)).toBeNull();
    servicesApi.list.mockResolvedValue(page([service(1)]));
    await userEvent.click(dialog.getByRole("button", { name: "Try again" }));
    expect(await dialog.findByText("Claude Code can use")).toBeInTheDocument();
    expect(dialog.queryByRole("alert")).toBeNull();
    expect(command(dialog)).toHaveValue(
      "onecli run --vault engineering -- claude",
    );
  });

  it("follows the agent live: connected, then the first credential added", async () => {
    const arrived = aSessionSummary({
      id: "s9",
      createdAt: "2026-12-16T10:00:00.000Z",
      startedBy: {
        via: "identity",
        person: "Dana Levi",
        keyName: null,
        yourKey: null,
        identity: {
          id: "dev1",
          name: "ada-mbp",
          kind: "device",
          paused: false,
          deleted: false,
        },
      },
    });
    sessionsApi.list
      .mockResolvedValueOnce(page<AgentSessionSummary>([]))
      .mockResolvedValue(page([arrived]));
    activityApi.list.mockResolvedValue(
      page<ActivityRow>([
        {
          id: "r1",
          createdAt: "2026-12-16T10:00:05.000Z",
          vaultId: "v1",
          sessionId: "s9",
          sessionName: "claude-ada",
          method: "GET",
          host: "api.stripe.com",
          path: "/v1/charges",
          provider: "stripe",
          status: 200,
          latencyMs: 12,
          result: "allowed",
          approval: null,
          serviceIds: ["svc1"],
          services: [],
        },
      ]),
    );
    const dialog = await openAt(/^My computer/);
    expect(dialog.getByRole("status")).toHaveTextContent(
      "Waiting for Claude Code to start…",
    );
    await waitFor(
      () =>
        expect(dialog.getByRole("status")).toHaveTextContent(
          "It works. OneCLI added the Service 1 credentials.",
        ),
      { timeout: 6_000 },
    );
    // The session's panel, over the vault's sessions.
    expect(dialog.getByRole("link", { name: "View session" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/sessions?open=s9",
    );
  }, 15_000);
});

describe("A sandbox", () => {
  const openSandbox = async (
    tile: string,
    vault: NewSessionVault = ENGINEERING,
  ) => {
    const dialog = await openAt(/^A sandbox/, vault);
    await userEvent.click(dialog.getByRole("button", { name: tile }));
    return dialog;
  };
  const asServer = async (dialog: ReturnType<typeof within>) => {
    await userEvent.click(
      dialog.getByRole("radio", { name: /A server or CI/ }),
    );
  };

  it("shows the chosen choice's line under the choices, and each choice's line is its description", async () => {
    const dialog = await openSandbox("E2B");
    const agent = dialog.getByRole("radio", { name: "My coding agent" });
    const server = dialog.getByRole("radio", { name: "A server or CI" });
    // Its name is its label alone: the line is its description.
    expect(agent).toHaveAccessibleDescription(/signed in as you/);
    expect(server).toHaveAccessibleDescription(/its own auth key/);
    // Seen with no hover and no tap: a touch screen reads it too.
    const seen = (line: RegExp) =>
      dialog.queryByText(line, { ignore: "[hidden]" });
    expect(seen(/signed in as you/)).toBeVisible();
    expect(seen(/its own auth key/)).toBeNull();
    await userEvent.click(server);
    expect(seen(/its own auth key/)).toBeVisible();
    expect(seen(/signed in as you/)).toBeNull();
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("by your coding agent: one prompt, and no key", async () => {
    const dialog = await openSandbox("E2B");
    expect(
      dialog.getByRole("radio", { name: /My coding agent/ }),
    ).toBeChecked();
    const prompt = await dialog.findByLabelText("Prompt");
    await waitFor(() =>
      expect(prompt).toHaveTextContent(
        /Use curl to read https:\/\/onecli\.sh\/docs\/guides\/sandboxes\/e2b\.md, then follow "From a terminal" to connect an E2B sandbox to OneCLI for me\.\s*Vault: engineering\. Services: all\./,
      ),
    );
    expect(dialog.getByText("Each sandbox can use")).toBeInTheDocument();
    expect(machinesApi.create).not.toHaveBeenCalled();
    expect(machinesApi.createAuthKey).not.toHaveBeenCalled();
  });

  it("with every service taken out, gives no prompt and no heading for one, in either choice", async () => {
    const dialog = await openSandbox("E2B");
    await userEvent.click(
      await dialog.findByRole("button", { name: "Remove all" }),
    );
    expect(dialog.getByRole("alert")).toHaveTextContent(
      "Pick at least one service.",
    );
    expect(dialog.queryByLabelText("Prompt")).toBeNull();
    expect(
      dialog.queryByRole("heading", {
        name: "Paste this into your coding agent",
      }),
    ).toBeNull();
    await asServer(dialog);
    // The auth key is still there to make: only the prompt waits.
    expect(
      dialog.getByRole("button", { name: "Create auth key" }),
    ).toBeInTheDocument();
    expect(
      dialog.queryByRole("heading", {
        name: "Paste this into your coding agent",
      }),
    ).toBeNull();
  });

  it("from a server or CI: one click makes the machine and its key, shown once", async () => {
    machinesApi.create.mockResolvedValue(
      aMachine({ id: "m1", name: "E2B sandboxes", authKeyCount: 0 }),
    );
    machinesApi.createAuthKey.mockResolvedValue({
      ...anAuthKey(),
      key: AUTH_KEY,
    });
    const dialog = await openSandbox("E2B");
    await asServer(dialog);
    expect(
      dialog.getByText("It only starts sessions on Engineering."),
    ).toBeInTheDocument();
    await userEvent.click(
      dialog.getByRole("button", { name: "Create auth key" }),
    );
    expect(await dialog.findByLabelText("The auth key")).toHaveValue(AUTH_KEY);
    // The key takes the keyboard from the button it replaced.
    expect(dialog.getByLabelText("The auth key")).toHaveFocus();
    expect(machinesApi.create).toHaveBeenCalledWith(
      "v1",
      { name: "E2B sandboxes" },
      expect.any(String),
    );
    expect(machinesApi.createAuthKey).toHaveBeenCalledWith("m1", {
      name: expect.stringMatching(/^Key of /),
    });
    expect(
      dialog.getByText(/there\. Shown once\. Stops after 90 days unused\./),
    ).toBeInTheDocument();
    // The prompt says where the key is, and holds none.
    const prompt = dialog.getByLabelText("Prompt");
    expect(prompt).toHaveTextContent(
      /follow "From your code" so my code creates each E2B sandbox with its own OneCLI session\./,
    );
    expect(prompt).toHaveTextContent(/Never ask me for the key\./);
    expect(prompt.textContent).not.toContain(AUTH_KEY);
    // Back would lose it.
    expect(dialog.queryByRole("button", { name: "Back" })).toBeNull();
    expect(cached(dialog.client)).not.toContain(AUTH_KEY);
    expectNotKept(AUTH_KEY);
  });

  it("holds Back while the key is on its way, so it is never lost", async () => {
    machinesApi.create.mockResolvedValue(
      aMachine({ id: "m1", name: "E2B sandboxes", authKeyCount: 0 }),
    );
    let answer: (key: CreatedAuthKey) => void = () => {};
    machinesApi.createAuthKey.mockReturnValue(
      new Promise<CreatedAuthKey>((resolve) => {
        answer = resolve;
      }),
    );
    const dialog = await openSandbox("E2B");
    await asServer(dialog);
    await userEvent.click(
      dialog.getByRole("button", { name: "Create auth key" }),
    );
    await waitFor(() =>
      expect(dialog.getByRole("button", { name: "Back" })).toBeDisabled(),
    );
    answer({ ...anAuthKey(), key: AUTH_KEY });
    expect(await dialog.findByLabelText("The auth key")).toHaveValue(AUTH_KEY);
    expect(dialog.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("adds a key to the machine that is there already", async () => {
    machinesApi.listOfVault.mockResolvedValue(
      page([aMachine({ id: "m7", name: "Daytona sandboxes" })]),
    );
    machinesApi.createAuthKey.mockResolvedValue({
      ...anAuthKey(),
      key: AUTH_KEY,
    });
    const dialog = await openSandbox("Daytona");
    await asServer(dialog);
    expect(
      await dialog.findByText("Skip this if it already has one."),
    ).toBeInTheDocument();
    await userEvent.click(
      dialog.getByRole("button", { name: "Create auth key" }),
    );
    await dialog.findByLabelText("The auth key");
    expect(machinesApi.create).not.toHaveBeenCalled();
    expect(machinesApi.createAuthKey).toHaveBeenCalledWith(
      "m7",
      expect.anything(),
    );
  });

  it("uses the machine a teammate made meanwhile, when the name is taken", async () => {
    machinesApi.listOfVault
      .mockResolvedValueOnce(page<Machine>([]))
      .mockResolvedValue(page([aMachine({ id: "m8", name: "E2B sandboxes" })]));
    machinesApi.create.mockRejectedValue(refusal(409, "taken"));
    machinesApi.createAuthKey.mockResolvedValue({
      ...anAuthKey(),
      key: AUTH_KEY,
    });
    const dialog = await openSandbox("E2B");
    await asServer(dialog);
    await userEvent.click(
      dialog.getByRole("button", { name: "Create auth key" }),
    );
    await dialog.findByLabelText("The auth key");
    expect(machinesApi.createAuthKey).toHaveBeenCalledWith(
      "m8",
      expect.anything(),
    );
  });

  it("is off for one who does not manage the vault, and says who can", async () => {
    const dialog = await openSandbox("E2B", {
      ...ENGINEERING,
      canManage: false,
    });
    await asServer(dialog);
    expect(
      dialog.getByRole("button", { name: "Create auth key" }),
    ).toBeDisabled();
    expect(
      dialog.getByText("Only a manager of Engineering can create one."),
    ).toBeInTheDocument();
  });

  it("is off for a paused machine, with the way to turn it on", async () => {
    machinesApi.listOfVault.mockResolvedValue(
      page([aMachine({ id: "m7", name: "E2B sandboxes", paused: true })]),
    );
    const dialog = await openSandbox("E2B");
    await asServer(dialog);
    expect(
      await dialog.findByRole("link", { name: "Turn it on" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/access/machines/m7");
    expect(
      dialog.getByRole("button", { name: "Create auth key" }),
    ).toBeDisabled();
  });

  it("says why when the key is refused, and keeps the button", async () => {
    machinesApi.create.mockResolvedValue(aMachine({ id: "m1" }));
    machinesApi.createAuthKey.mockRejectedValue(refusal(403));
    const dialog = await openSandbox("E2B");
    await asServer(dialog);
    await userEvent.click(
      dialog.getByRole("button", { name: "Create auth key" }),
    );
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent("Only a manager of this vault can.");
    expect(alert).toHaveTextContent("req-7");
    expect(dialog.queryByLabelText("The auth key")).toBeNull();
  });

  describe.each([
    { choice: "by your coding agent", server: false },
    { choice: "from a server or CI", server: true },
  ])("$choice", ({ server }) => {
    const openChoice = async () => {
      const dialog = await openSandbox("E2B");
      if (server) await asServer(dialog);
      return dialog;
    };

    it("shows no prompt while the services are read: it would give every one", async () => {
      let answer: (value: ReturnType<typeof page<Service>>) => void = () => {};
      servicesApi.list.mockReturnValue(
        new Promise((resolve) => {
          answer = resolve;
        }),
      );
      // Only the vault's own can be named, so the prompt names them.
      sharedSeam.failed = true;
      const dialog = await openChoice();
      expect(
        await dialog.findByRole("status", { name: "Loading the prompt" }),
      ).toBeInTheDocument();
      expect(dialog.queryByLabelText("Prompt")).toBeNull();
      answer(page([service(1, { name: "stripe" })]));
      expect(await dialog.findByLabelText("Prompt")).toHaveTextContent(
        "Vault: engineering. Services: stripe.",
      );
      expect(
        dialog.queryByRole("status", { name: "Loading the prompt" }),
      ).toBeNull();
    });

    it("says so when the services cannot be read, and offers no prompt until they are", async () => {
      servicesApi.list.mockRejectedValue(refusal(403));
      const dialog = await openChoice();
      const alert = await dialog.findByRole("alert");
      expect(alert).toHaveTextContent("Could not load this vault’s services.");
      expect(dialog.queryByLabelText("Prompt")).toBeNull();
      expect(
        dialog.queryByRole("status", { name: "Loading the prompt" }),
      ).toBeNull();
      servicesApi.list.mockResolvedValue(page([service(1)]));
      await userEvent.click(dialog.getByRole("button", { name: "Try again" }));
      expect(await dialog.findByLabelText("Prompt")).toHaveTextContent(
        "Vault: engineering. Services: all.",
      );
      expect(dialog.queryByRole("alert")).toBeNull();
    });
  });

  it("Modal starts only from code: nothing to choose", async () => {
    const dialog = await openSandbox("Modal");
    expect(dialog.queryByRole("radio", { name: /My coding agent/ })).toBeNull();
    expect(
      dialog.getByRole("button", { name: "Create auth key" }),
    ).toBeInTheDocument();
  });

  it("Docker makes containers, and its machine says so", async () => {
    machinesApi.create.mockResolvedValue(aMachine({ id: "m1" }));
    machinesApi.createAuthKey.mockResolvedValue({
      ...anAuthKey(),
      key: AUTH_KEY,
    });
    const dialog = await openSandbox("Docker");
    expect(dialog.getByText("Who creates the containers?")).toBeInTheDocument();
    await asServer(dialog);
    await userEvent.click(
      dialog.getByRole("button", { name: "Create auth key" }),
    );
    await dialog.findByLabelText("The auth key");
    expect(machinesApi.create).toHaveBeenCalledWith(
      "v1",
      { name: "Docker containers" },
      expect.any(String),
    );
  });
});

describe("Manual", () => {
  const openDialog = async () => {
    const dialog = await openAt(/^Manual/);
    await dialog.findByRole("checkbox", { name: /Service 1/ });
    return dialog;
  };
  const create = (dialog: ReturnType<typeof within>) =>
    userEvent.click(
      dialog.getByRole("button", { name: "Create session token" }),
    );
  const tokenShown = () =>
    screen.findByRole("heading", { name: "Your session token" });

  it("Create is off until a service is ticked", async () => {
    const dialog = await openDialog();
    const button = dialog.getByRole("button", { name: "Create session token" });
    expect(button).toBeDisabled();
    expect(tickedIn(dialog)).toBe(0);
    // Two rows are read at a glance: no search, and no count.
    expect(dialog.queryByRole("searchbox")).toBeNull();
    expect(dialog.queryByText(/selected/)).toBeNull();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    expect(button).toBeEnabled();
    expect(tickedIn(dialog)).toBe(1);
    expect(sessionsApi.start).not.toHaveBeenCalled();
  });

  it("holds Back while the session starts, so its token is never lost", async () => {
    sessionsApi.start.mockReturnValue(new Promise(() => {}));
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    await create(dialog);
    expect(dialog.getByRole("button", { name: "Back" })).toBeDisabled();
  });

  it("offers a search once the list is long, and Select all ticks what it shows, and no more", async () => {
    servicesApi.list.mockResolvedValue(
      page([
        service(1, { name: "Stripe live" }),
        service(2, { name: "Stripe test" }),
        ...Array.from({ length: 7 }, (_, i) => service(i + 3)),
      ]),
    );
    const dialog = await openAt(/^Manual/);
    await userEvent.type(
      await dialog.findByRole("searchbox", { name: "Search services" }),
      "stripe",
    );
    expect(dialog.queryByRole("checkbox", { name: /Service 3/ })).toBeNull();
    await userEvent.click(dialog.getByRole("button", { name: "Select all" }));
    expect(tickedIn(dialog)).toBe(2);
    expect(dialog.getByRole("checkbox", { name: /Stripe live/ })).toBeChecked();
    expect(dialog.getByRole("checkbox", { name: /Stripe test/ })).toBeChecked();
    await userEvent.clear(dialog.getByRole("searchbox"));
    expect(tickedIn(dialog)).toBe(2);
  });

  it("Select all turns to Clear once all are ticked, and Clear unticks them", async () => {
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("button", { name: "Select all" }));
    expect(tickedIn(dialog)).toBe(2);
    await userEvent.click(dialog.getByRole("button", { name: "Clear" }));
    expect(tickedIn(dialog)).toBe(0);
    expect(
      dialog.getByRole("button", { name: "Select all" }),
    ).toBeInTheDocument();
  });

  it("starts on this vault with the ticked services, 7 days, and no name when none is typed", async () => {
    sessionsApi.start.mockResolvedValue(started());
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 2/ }));
    await create(dialog);
    await tokenShown();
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
    await create(dialog);
    await tokenShown();
    expect(sessionsApi.start.mock.calls[0]?.[0]).toMatchObject({
      name: "release-bot",
    });
  });

  it("shows the token once, with the two places to use it, and keeps it nowhere else", async () => {
    sessionsApi.start.mockResolvedValue(started());
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    await create(dialog);
    expect(await screen.findByLabelText("The session token")).toHaveValue(
      TOKEN,
    );
    expect(
      dialog.getByText("Copy it now. It is shown once."),
    ).toBeInTheDocument();
    // In a terminal: the token goes in at the prompt, never the command.
    const connect = dialog.getByLabelText("Connect");
    expect(connect).toHaveDisplayValue(/onecli connect --token -$/);
    await userEvent.click(
      dialog.getByRole("radio", { name: "In CI or Docker" }),
    );
    expect(dialog.getByText("ONECLI_AGENT_TOKEN")).toBeInTheDocument();
    expect(dialog.getByLabelText("Connect")).toHaveValue(
      "onecli connect --from-env",
    );
    // Connect writes the settings for the shells after it.
    expect(
      dialog.getByText(/Then start the agent in a new login shell/),
    ).toHaveTextContent("Then start the agent in a new login shell (sh -l).");
    // What the session got, from the API's answer.
    expect(dialog.getByText("It can use")).toBeInTheDocument();
    // There is nothing to go back to.
    expect(dialog.queryByRole("button", { name: "Back" })).toBeNull();
    expect(cached(dialog.client)).not.toContain(TOKEN);
    expectNotKept(TOKEN);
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
      expect(dialog.getAllByRole("checkbox")).toHaveLength(3);
      expect(tickedIn(dialog)).toBe(0);
      await userEvent.click(
        dialog.getByRole("checkbox", { name: /Team Anthropic key/ }),
      );
      await create(dialog);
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
      // Select all ticks what can be ticked: two of the vault's own and
      // one shared.
      expect(tickedIn(dialog)).toBe(0);
      await userEvent.click(dialog.getByRole("button", { name: "Select all" }));
      expect(tickedIn(dialog)).toBe(3);
      expect(off).not.toBeChecked();
      await create(dialog);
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
      expect(dialog.getAllByRole("checkbox")).toHaveLength(2);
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
      expect(dialog.getAllByRole("checkbox")).toHaveLength(2);
      expect(dialog.queryByText("Shared")).toBeNull();
    });
  });

  it("stays open on a refusal and says why in the API's words for a limit", async () => {
    sessionsApi.start.mockRejectedValue(
      refusal(409, "Your plan allows 5 live agent sessions."),
    );
    const dialog = await openDialog();
    await userEvent.click(dialog.getByRole("checkbox", { name: /Service 1/ }));
    await create(dialog);
    const alert = await dialog.findByRole("alert");
    expect(alert).toHaveTextContent("Your plan allows 5 live agent sessions.");
    expect(alert).toHaveTextContent("req-7");
    expect(screen.queryByLabelText("The session token")).toBeNull();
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
    ).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?open=svc1&panel=permissions",
    );
  });
});
