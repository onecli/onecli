// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/api/me";
import type {
  AgentSessionRequest,
  ApproveAgentSessionRequest,
} from "@/lib/api/v2-agent-session-requests";
import type { Service } from "@/lib/api/v2-services";
import { aService } from "@/lib/screens/services/service-fixtures";
import { stubMatchMedia } from "@/test/match-media";

interface VaultRow {
  id: string;
  name: string;
  serviceCount: number;
}

const nav = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(nav.search),
}));

const mocks = vi.hoisted(() => ({
  me: vi.fn<() => Promise<Me>>(),
  verify: vi.fn<(code: string, org: string) => Promise<AgentSessionRequest>>(),
  approve:
    vi.fn<
      (
        id: string,
        code: string,
        session: ApproveAgentSessionRequest,
        org: string,
      ) => Promise<AgentSessionRequest>
    >(),
  deny: vi.fn<
    (id: string, code: string, org: string) => Promise<AgentSessionRequest>
  >(),
  vaults:
    vi.fn<
      (org: string) => Promise<{ data: VaultRow[]; nextCursor: string | null }>
    >(),
  services:
    vi.fn<
      (
        vaultId: string,
        org: string,
      ) => Promise<{ services: Service[]; truncated: boolean }>
    >(),
  sources:
    vi.fn<
      (
        vaultId: string,
        org: string,
      ) => Promise<import("@/lib/api/v2-sources").VaultSource[]>
    >(),
}));

// The build's shared services, as the seam gives them. Empty: what the
// open-source build's stand-in answers, a build with no shared services.
const sharedSeam = vi.hoisted(() => ({
  options:
    [] as import("@/lib/screens/sessions/session-service-words").PickableService[],
  failed: false,
  canOpen: false,
  /** What the pickers asked the seam with, call by call. */
  asked: [] as unknown[],
}));
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: () => null,
  useSharedServiceOptions: (ask: unknown) => {
    sharedSeam.asked.push(ask);
    return {
      data: sharedSeam.failed ? undefined : sharedSeam.options,
      isError: sharedSeam.failed,
      error: null,
    };
  },
  useCanOpenSharedServices: () => sharedSeam.canOpen,
}));
vi.mock("@/lib/api/me", () => ({ get: mocks.me }));
vi.mock("@/lib/api/v2-agent-session-requests", async (importOriginal) => {
  const real =
    await importOriginal<
      typeof import("@/lib/api/v2-agent-session-requests")
    >();
  return {
    ...real,
    verify: mocks.verify,
    approve: mocks.approve,
    deny: mocks.deny,
    vaults: mocks.vaults,
    services: mocks.services,
    sources: mocks.sources,
  };
});

const { StartSessionPage } = await import("./start-session-page");
const { codeFromLink } = await import("./user-code");

const REQUEST: AgentSessionRequest = {
  id: "q1",
  name: "scout",
  runtime: "docker",
  kind: "claude",
  expiresAt: "2026-11-26T17:15:00.000Z",
};

const org = (id: string, name: string): Me["organizations"][number] => ({
  id,
  name,
  slug: id,
  role: "owner",
  logoUrl: null,
});

const me = (
  organizations: Me["organizations"],
  activeOrganizationId: string | null = organizations[0]?.id ?? null,
): Me => ({
  user: {
    id: "u1",
    email: "u1@example.com",
    name: null,
    signsInWithEmail: false,
  },
  organizations,
  activeOrganizationId,
});

const vault = (id: string, name: string, serviceCount: number): VaultRow => ({
  id,
  name,
  serviceCount,
});

const service = (id: string, name: string, vaultId: string): Service =>
  aService({ id, name, vaultId });

const renderPage = (search = "") => {
  nav.search = search;
  window.history.replaceState(null, "", `/start-session${search}`);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<StartSessionPage />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
};

/** Types the code and continues to the second step. */
const enterCode = async (code = "ktrm-dqwx") => {
  fireEvent.change(await screen.findByLabelText("Code"), {
    target: { value: code },
  });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
};

const approveButton = () =>
  screen.getByRole<HTMLButtonElement>("button", { name: "Approve" });

/** Picks a vault and waits for its services to be listed. */
const pickVault = async (name: string, firstService: RegExp) => {
  fireEvent.click(await screen.findByRole("radio", { name }));
  return screen.findByRole("checkbox", { name: firstService });
};

describe("StartSessionPage", () => {
  beforeEach(() => {
    stubMatchMedia();
    Element.prototype.scrollIntoView = vi.fn();
    Element.prototype.hasPointerCapture = vi.fn(() => false);
    sharedSeam.options = [];
    sharedSeam.failed = false;
    sharedSeam.asked = [];
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.me.mockResolvedValue(me([org("org-1", "Acme")]));
    mocks.verify.mockResolvedValue(REQUEST);
    mocks.approve.mockResolvedValue(REQUEST);
    mocks.deny.mockResolvedValue(REQUEST);
    mocks.vaults.mockResolvedValue({
      data: [vault("v1", "Research", 3), vault("v2", "Staging", 1)],
      nextCursor: null,
    });
    mocks.sources.mockResolvedValue([]);
    mocks.services.mockImplementation(async (vaultId) => ({
      services:
        vaultId === "v2"
          ? [service("s-a", "Staging key", "v2")]
          : [
              service("r-a", "Stripe key", vaultId),
              service("r-b", "GitHub key", vaultId),
            ],
      truncated: false,
    }));
  });

  afterEach(() => {
    cleanup();
  });

  it("marks the step the person is on: Code, then Session, then Done", async () => {
    renderPage();
    const current = () =>
      document.querySelector('[aria-current="step"]')?.textContent ?? "";
    await screen.findByLabelText("Code");
    expect(current()).toBe("1Code");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Start an agent session",
    );
    await enterCode();
    await screen.findByText("scout");
    expect(current()).toBe("2Session");
    // The vault list on screen means the step's effects have run, so its
    // mutation has a listener: a click before that settles the deny but
    // drops its onSuccess, and the page never reaches Done.
    await screen.findByText("Research");
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await screen.findByText("Denied. No session was started.");
    expect(current()).toBe("3Done");
  });

  it("shows what the request says about itself, and the warning, once the code is found", async () => {
    renderPage();
    await enterCode();
    expect(await screen.findByText("scout")).toBeTruthy();
    expect(screen.getByText("docker")).toBeTruthy();
    expect(screen.getByText("claude")).toBeTruthy();
    // Labelled as the asker's own words, and in no heading.
    for (const label of [
      "It calls itself",
      "It says it is",
      "It says it runs on",
    ])
      expect(screen.getByText(label)).toBeTruthy();
    for (const heading of screen.getAllByRole("heading"))
      expect(heading.textContent).not.toMatch(/scout|docker|claude/);
    // The sentence, word for word, and the code to hold against the agent's.
    expect(
      screen.getByText(
        "Only go on if you started this yourself, on your own computer, just now. Check the code matches the one your agent shows.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("KTRM-DQWX")).toBeTruthy();
    expect(screen.getByText(/deny it/)).toBeTruthy();
    // Nothing is chosen for the person, and Approve waits for a pick.
    for (const box of screen.queryAllByRole("checkbox"))
      expect(box.getAttribute("aria-checked")).not.toBe("true");
    expect(
      screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: "Deny" }).hasAttribute("disabled"),
    ).toBe(false);
    expect(mocks.verify).toHaveBeenCalledWith("ktrm-dqwx", "org-1");
  });

  it("draws an agent's own words as text, never as markup or a link", async () => {
    mocks.verify.mockResolvedValue({
      ...REQUEST,
      name: '<img src=x onerror="alert(1)">',
      runtime: "<a href='https://evil.test'>docker</a>",
      kind: "javascript:alert(1)",
    });
    renderPage();
    await enterCode();
    expect(
      await screen.findByText('<img src=x onerror="alert(1)">'),
    ).toBeTruthy();
    expect(document.querySelector("img[src='x']")).toBeNull();
    expect(document.querySelector("a[href*='evil.test']")).toBeNull();
    expect(document.querySelector("a[href^='javascript:']")).toBeNull();
  });

  it("picks no vault for a person who can use several, and lists no service until one is picked", async () => {
    renderPage();
    await enterCode();
    await screen.findByText("Research");
    expect(screen.queryByRole("radio", { checked: true })).toBeNull();
    expect(approveButton().disabled).toBe(true);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(mocks.services).not.toHaveBeenCalled();
  });

  it("Approve is off until a service is ticked, and says what the session gets", async () => {
    renderPage();
    await enterCode();
    const stripe = await pickVault("Research", /Stripe key/);
    expect(mocks.services).toHaveBeenCalledWith("v1", "org-1");
    expect(approveButton().disabled).toBe(true);
    expect(
      screen.getByText("Tick the services of Research this session may use."),
    ).toBeTruthy();
    fireEvent.click(stripe);
    expect(approveButton().disabled).toBe(false);
    expect(
      screen.getByText(
        "The session gets 1 service of Research, and nothing else.",
      ),
    ).toBeTruthy();
  });

  it("names the vault of a person who can use exactly one, with nothing to pick", async () => {
    mocks.vaults.mockResolvedValue({
      data: [vault("v1", "Research", 2)],
      nextCursor: null,
    });
    renderPage();
    await enterCode();
    expect(await screen.findByText("Research")).toBeTruthy();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(
      await screen.findByRole("checkbox", { name: /Stripe key/ }),
    ).toBeTruthy();
  });

  it("picks none when one vault is shown but there are more", async () => {
    mocks.vaults.mockResolvedValue({
      data: [vault("v1", "Research", 2)],
      nextCursor: "c2",
    });
    renderPage();
    await enterCode();
    await screen.findByRole("radio", { name: "Research" });
    expect(screen.queryByRole("radio", { checked: true })).toBeNull();
    expect(approveButton().disabled).toBe(true);
  });

  it("does not carry one vault's ticks to another", async () => {
    renderPage();
    await enterCode();
    fireEvent.click(await pickVault("Research", /Stripe key/));
    expect(approveButton().disabled).toBe(false);
    await pickVault("Staging", /Staging key/);
    expect(approveButton().disabled).toBe(true);
    expect(screen.queryByRole("checkbox", { checked: true })).toBeNull();
  });

  it("approves with the code, the vault, the ticked services, the asked name and 7 days, then says so", async () => {
    renderPage();
    await enterCode("KTRM-DQWX");
    fireEvent.click(await pickVault("Research", /GitHub key/));
    fireEvent.click(approveButton());
    expect(
      await screen.findByText(
        /Approved\. The agent session starts when the agent picks it up/,
      ),
    ).toBeTruthy();
    expect(screen.getByText("Research")).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledWith(
      "q1",
      "KTRM-DQWX",
      {
        vaultId: "v1",
        services: ["r-b"],
        name: "scout",
        expiresIn: 7 * 24 * 60 * 60,
      },
      "org-1",
    );
    expect(mocks.deny).not.toHaveBeenCalled();
  });

  // A session reads from a password manager only when it lists it: the
  // code page can give one, as New agent session can.
  it("lists the vault's paired password manager, read in the chosen organization, and sends a ticked one", async () => {
    mocks.sources.mockResolvedValue([
      {
        id: "src1",
        provider: "bitwarden",
        sessionsCanList: true,
        name: null,
        status: "paired",
        lastConnectedAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ]);
    renderPage();
    await enterCode("KTRM-DQWX");
    fireEvent.click(await pickVault("Research", /GitHub key/));
    expect(mocks.sources).toHaveBeenCalledWith("v1", "org-1");
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "Bitwarden: every login it holds",
      }),
    );
    expect(
      screen.getByText(
        "The session gets 1 service and 1 password manager of Research, and nothing else.",
      ),
    ).toBeTruthy();
    fireEvent.click(approveButton());
    expect(
      await screen.findByText(/with 1 service and 1 password manager\./),
    ).toBeTruthy();
    expect(mocks.approve.mock.calls[0]?.[2]).toMatchObject({
      services: ["r-b"],
      sourceIds: ["src1"],
    });
  });

  // The API says a session cannot list this one: it has no tick, its row
  // says how it is used, and it is never sent.
  it("a password manager a session cannot list has no tick, and its row says how it is used", async () => {
    mocks.sources.mockResolvedValue([
      {
        id: "src2",
        provider: "onepassword",
        sessionsCanList: false,
        name: null,
        status: "paired",
        lastConnectedAt: null,
        createdAt: "2026-12-01T00:00:00.000Z",
      },
    ]);
    renderPage();
    await enterCode("KTRM-DQWX");
    fireEvent.click(await pickVault("Research", /GitHub key/));
    expect(
      await screen.findByText(/used through keys that point at it/),
    ).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /1Password/ })).toBeNull();
    fireEvent.click(approveButton());
    await screen.findByText(/Approved/);
    expect(mocks.approve.mock.calls[0]?.[2]).not.toHaveProperty("sourceIds");
  });

  // A stale list still says 1Password can be listed. The server refuses
  // it. Its sentence is shown once, at the password managers, and the list
  // is read again. The new list says it cannot be listed: its tick goes,
  // and the next approval is sent without it.
  it("shows the API's sentence at the password managers when it refuses one that was ticked, and sends without it once the list says so", async () => {
    const { V2ApiError } = await import("@/lib/api/v2-client");
    const STALE = {
      id: "src2",
      provider: "onepassword",
      sessionsCanList: true,
      name: null,
      status: "paired",
      lastConnectedAt: null,
      createdAt: "2026-12-01T00:00:00.000Z",
    };
    mocks.sources
      .mockResolvedValueOnce([STALE])
      .mockResolvedValue([{ ...STALE, sessionsCanList: false }]);
    mocks.approve.mockRejectedValueOnce(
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
    renderPage();
    await enterCode("KTRM-DQWX");
    fireEvent.click(await pickVault("Research", /GitHub key/));
    fireEvent.click(
      await screen.findByRole("checkbox", {
        name: "1Password: every login it holds",
      }),
    );
    fireEvent.click(approveButton());
    expect(
      await screen.findAllByText(
        "1Password is used through keys that point at it, so an agent session cannot list it.",
      ),
    ).toHaveLength(1);
    // At the list, not under the form: it is the list's description.
    expect(
      screen.getByRole("group", { name: "Services" }),
    ).toHaveAccessibleDescription(
      "1Password is used through keys that point at it, so an agent session cannot list it.",
    );
    // The list was stale: it is read again.
    await waitFor(() => expect(mocks.sources).toHaveBeenCalledTimes(2));
    // The new list: a row with no tick that says how it is used.
    await waitFor(() =>
      expect(screen.queryByRole("checkbox", { name: /1Password/ })).toBeNull(),
    );
    expect(
      screen
        .getByText(/used through keys that point at it, by every/)
        .closest("p")?.textContent,
    ).toBe(
      "1Password: used through keys that point at it, by every agent session that has the key",
    );
    fireEvent.click(approveButton());
    await screen.findByText(/Approved/);
    expect(mocks.approve.mock.calls[0]?.[2]).toMatchObject({
      sourceIds: ["src2"],
    });
    expect(mocks.approve.mock.calls[1]?.[2]).toMatchObject({
      services: ["r-b"],
    });
    expect(mocks.approve.mock.calls[1]?.[2]).not.toHaveProperty("sourceIds");
  });

  it("sends the name the person typed over the one the agent asked for", async () => {
    renderPage();
    await enterCode("KTRM-DQWX");
    fireEvent.click(await pickVault("Research", /Stripe key/));
    fireEvent.change(screen.getByLabelText(/^Name/), {
      target: { value: "  release-bot " },
    });
    fireEvent.click(approveButton());
    await screen.findByText(/Approved/);
    expect(mocks.approve.mock.calls[0]?.[2]).toMatchObject({
      name: "release-bot",
    });
  });

  it("denies without a vault picked", async () => {
    renderPage();
    await enterCode("KTRM-DQWX");
    await screen.findByText("Research");
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(
      await screen.findByText("Denied. No session was started."),
    ).toBeTruthy();
    expect(mocks.deny).toHaveBeenCalledWith("q1", "KTRM-DQWX", "org-1");
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("shows a taken name on the name field, read from the refusal's issue", async () => {
    const { V2ApiError } = await import("@/lib/api/v2-client");
    mocks.approve.mockRejectedValue(
      new V2ApiError({
        status: 409,
        code: "conflict",
        message: "the api's own sentence",
        details: [{ field: "name", issue: "name_taken", message: "Taken." }],
        requestId: null,
      }),
    );
    renderPage();
    await enterCode("KTRM-DQWX");
    fireEvent.click(await pickVault("Research", /GitHub key/));
    fireEvent.click(approveButton());
    const alert = await screen.findByText(
      "An agent session on this vault that is not over already has this name. Use another.",
    );
    const name = screen.getByLabelText(/^Name/);
    expect(name.getAttribute("aria-invalid")).toBe("true");
    expect(name.getAttribute("aria-describedby")).toBe(alert.id);
    expect(screen.queryByText("the api's own sentence")).toBeNull();
    expect(screen.queryByText(/Approved/)).toBeNull();
  });

  it("says the plan's limit, and that a request is over, in the API's words, and stays on the page", async () => {
    const { V2ApiError } = await import("@/lib/api/v2-client");
    for (const [status, code, message] of [
      [403, "forbidden", "Your plan allows 5 live agent sessions."],
      [
        404,
        "not_found",
        "That code is not right, or it has expired. Check it and try again.",
      ],
    ] as const) {
      mocks.approve.mockRejectedValue(
        new V2ApiError({ status, code, message, details: [], requestId: null }),
      );
      const { unmount } = renderPage();
      await enterCode("KTRM-DQWX");
      fireEvent.click(await pickVault("Research", /GitHub key/));
      fireEvent.click(approveButton());
      expect((await screen.findByText(message)).getAttribute("role")).toBe(
        "alert",
      );
      expect(screen.queryByText(/Approved/)).toBeNull();
      unmount();
    }
  });

  it("after too many wrong codes, says so and turns Continue off for the API's wait", async () => {
    const { V2ApiError } = await import("@/lib/api/v2-client");
    mocks.verify.mockRejectedValue(
      new V2ApiError({
        status: 429,
        code: "rate_limited",
        message: "Too many wrong codes. Wait 15 minutes, then try again.",
        details: [],
        requestId: null,
        retryAfterSeconds: 900,
      }),
    );
    renderPage();
    await enterCode("BBBB-BBBB");
    await screen.findByText(
      "Too many wrong codes. Wait 15 minutes, then try again.",
    );
    const go = screen.getByRole("button", { name: "Continue" });
    await waitFor(() => expect(go.hasAttribute("disabled")).toBe(true));
  });

  it("shows a wrong code's refusal next to the field and stays on the first step", async () => {
    const { V2ApiError } = await import("@/lib/api/v2-client");
    mocks.verify.mockRejectedValue(
      new V2ApiError({
        status: 404,
        code: "not_found",
        message:
          "That code is not right, or it has expired. Check it and try again.",
        details: [],
        requestId: null,
      }),
    );
    renderPage();
    await enterCode("BBBB-BBBB");
    const alert = await screen.findByRole("alert");
    // The dashboard's one sentence, whatever the API said: it must not
    // tell a wrong code from one that is over.
    expect(alert.textContent).toBe(
      "No request is waiting under that code. Check it against the one your agent shows, or ask the agent to run onecli connect again.",
    );
    expect(screen.getByLabelText("Code")).toBeTruthy();
    expect(screen.queryByText(/Only go on if you started this/)).toBeNull();
  });

  it("a person in several organizations picks one, and the vaults and services follow it", async () => {
    mocks.me.mockResolvedValue(
      me([org("org-1", "Acme"), org("org-2", "Globex")]),
    );
    mocks.vaults.mockImplementation(async (organizationId) =>
      organizationId === "org-2"
        ? { data: [vault("g1", "Globex vault", 4)], nextCursor: null }
        : {
            data: [vault("v1", "Research", 3), vault("v2", "Staging", 1)],
            nextCursor: null,
          },
    );
    renderPage();
    await enterCode("KTRM-DQWX");
    fireEvent.click(await pickVault("Research", /Stripe key/));
    fireEvent.click(screen.getByRole("radio", { name: "Globex" }));
    // Neither the vault nor the ticks of the first organization carry over.
    expect(await screen.findByText("Globex vault")).toBeTruthy();
    const key = await screen.findByRole("checkbox", { name: /Stripe key/ });
    expect(mocks.services).toHaveBeenCalledWith("g1", "org-2");
    expect(approveButton().disabled).toBe(true);
    fireEvent.click(key);
    fireEvent.click(approveButton());
    await screen.findByText(/Approved/);
    expect(mocks.approve).toHaveBeenCalledWith(
      "q1",
      "KTRM-DQWX",
      expect.objectContaining({ vaultId: "g1", services: ["r-a"] }),
      "org-2",
    );
  });

  describe("the second step, when something is missing or refused", () => {
    const refused = async (status: number, message: string) => {
      const { V2ApiError } = await import("@/lib/api/v2-client");
      return new V2ApiError({
        status,
        code: "forbidden",
        message,
        details: [],
        requestId: null,
      });
    };

    it("a person with no vault is told to make one, and can still deny", async () => {
      mocks.vaults.mockResolvedValue({ data: [], nextCursor: null });
      renderPage();
      await enterCode();
      expect(
        await screen.findByText(
          "You have no vault to start a session on here. Make one first, then ask the agent to start again.",
        ),
      ).toBeInTheDocument();
      expect(screen.queryByRole("radio")).toBeNull();
      expect(approveButton()).toBeDisabled();
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
      expect(mocks.services).not.toHaveBeenCalled();
    });

    it("says why the vaults could not be read, and lists none", async () => {
      mocks.vaults.mockRejectedValue(await refused(403, "Not in this org."));
      renderPage();
      await enterCode();
      expect(await screen.findByText("Not in this org.")).toHaveAttribute(
        "role",
        "alert",
      );
      expect(screen.queryByRole("radio")).toBeNull();
      expect(screen.queryByText(/You have no vault/)).toBeNull();
      expect(approveButton()).toBeDisabled();
    });

    it("says why a vault's services could not be read, in place of the list", async () => {
      mocks.services.mockRejectedValue(await refused(403, "No services."));
      renderPage();
      await enterCode();
      await userEvent.click(
        await screen.findByRole("radio", { name: "Research" }),
      );
      expect(await screen.findByText("No services.")).toHaveAttribute(
        "role",
        "alert",
      );
      expect(screen.queryByRole("checkbox")).toBeNull();
      expect(approveButton()).toBeDisabled();
    });

    it("says only the first vaults are shown when there are more", async () => {
      mocks.vaults.mockResolvedValue({
        data: [vault("v1", "Research", 2)],
        nextCursor: "c2",
      });
      renderPage();
      await enterCode();
      await screen.findByRole("radio", { name: "Research" });
      expect(
        screen.getByText("Showing your first 100 vaults."),
      ).toBeInTheDocument();
    });

    it("says nothing of more vaults when the list is whole (control)", async () => {
      renderPage();
      await enterCode();
      await screen.findByRole("radio", { name: "Research" });
      expect(screen.queryByText(/Showing your first/)).toBeNull();
    });

    it("says when a vault has more services than one session can be given at the start", async () => {
      mocks.services.mockResolvedValue({
        services: [
          service("r-a", "Stripe key", "v1"),
          service("r-b", "GitHub key", "v1"),
        ],
        truncated: true,
      });
      renderPage();
      await enterCode();
      await pickVault("Research", /Stripe key/);
      expect(
        screen.getByText(
          "This vault has more services than one session can be given at the start. The first 2 are listed. Add others from the session’s page.",
        ),
      ).toBeInTheDocument();
    });

    it("says nothing of more services when all are listed (control)", async () => {
      renderPage();
      await enterCode();
      await pickVault("Research", /Stripe key/);
      expect(screen.queryByText(/more services than one session/)).toBeNull();
    });

    it("a refused Deny says why and stays on the step", async () => {
      mocks.deny.mockRejectedValue(await refused(403, "Not yours to deny."));
      renderPage();
      await enterCode();
      await screen.findByText("Research");
      await userEvent.click(screen.getByRole("button", { name: "Deny" }));
      expect(await screen.findByText("Not yours to deny.")).toHaveAttribute(
        "role",
        "alert",
      );
      expect(screen.queryByText("Denied. No session was started.")).toBeNull();
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    });

    // Too many wrong codes can be answered at this step too: both answers
    // go off for the wait the API names.
    it.each(["Approve", "Deny"] as const)(
      "after too many wrong codes at %s, both answers are off for the API's wait",
      async (pressed) => {
        const { V2ApiError } = await import("@/lib/api/v2-client");
        const tooMany = new V2ApiError({
          status: 429,
          code: "rate_limited",
          message: "Too many wrong codes. Wait 15 minutes, then try again.",
          details: [],
          requestId: null,
          retryAfterSeconds: 900,
        });
        mocks.approve.mockRejectedValue(tooMany);
        mocks.deny.mockRejectedValue(tooMany);
        renderPage();
        await enterCode();
        await userEvent.click(await pickVault("Research", /GitHub key/));
        await userEvent.click(screen.getByRole("button", { name: pressed }));
        expect(
          await screen.findByText(
            "Too many wrong codes. Wait 15 minutes, then try again.",
          ),
        ).toHaveAttribute("role", "alert");
        await waitFor(() => expect(approveButton()).toBeDisabled());
        expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
      },
    );

    it("a refusal that is not about wrong codes leaves both answers on (control)", async () => {
      mocks.approve.mockRejectedValue(await refused(403, "Plan limit."));
      renderPage();
      await enterCode();
      await userEvent.click(await pickVault("Research", /GitHub key/));
      await userEvent.click(approveButton());
      await screen.findByText("Plan limit.");
      expect(approveButton()).toBeEnabled();
      expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    });

    it("says why the person could not be read, and shows no code field", async () => {
      mocks.me.mockRejectedValue(await refused(403, "Signed out."));
      renderPage();
      expect(await screen.findByText("Signed out.")).toBeInTheDocument();
      expect(screen.queryByLabelText("Code")).toBeNull();
      expect(mocks.verify).not.toHaveBeenCalled();
    });
  });

  it("sends the end the person chose in place of 7 days", async () => {
    renderPage();
    await enterCode("KTRM-DQWX");
    await userEvent.click(await pickVault("Research", /GitHub key/));
    await userEvent.click(screen.getByRole("combobox", { name: "Ends" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "When I end it" }),
    );
    await userEvent.click(approveButton());
    await waitFor(() =>
      expect(mocks.approve.mock.calls).toEqual([
        [
          "q1",
          "KTRM-DQWX",
          {
            vaultId: "v1",
            services: ["r-b"],
            name: "scout",
            noExpiry: true,
          },
          "org-1",
        ],
      ]),
    );
  });

  // This page's address names no organization: the shared services are
  // read in the one the person chose.
  it("lists a shared service of the chosen organization's vault, and sends it ticked", async () => {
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
    renderPage();
    await enterCode("KTRM-DQWX");
    await pickVault("Research", /Stripe key/);
    expect(sharedSeam.asked.at(-1)).toEqual({
      vaultId: "v1",
      organizationId: "org-1",
    });
    await userEvent.click(
      screen.getByRole("checkbox", { name: /Team Anthropic key/ }),
    );
    await userEvent.click(approveButton());
    await waitFor(() =>
      expect(mocks.approve.mock.calls[0]?.[2].services).toEqual(["sh1"]),
    );
  });

  it("lists the vault's own alone, and says so, when the shared ones cannot be read", async () => {
    sharedSeam.failed = true;
    renderPage();
    await enterCode();
    await pickVault("Research", /Stripe key/);
    expect(
      screen.getByText(
        "Could not load the services your organization shares with this vault. Its own are listed.",
      ),
    ).toBeInTheDocument();
  });

  // Nothing on the page writes a typed code anywhere: this guards against
  // that being added.
  it("never puts a typed code in the address", async () => {
    renderPage();
    await enterCode("KTRM-DQWX");
    await screen.findByText("Research");
    expect(window.location.href).not.toContain("KTRM");
  });

  it("a code the link carried fills the field, leaves the address, and is not sent until Continue", async () => {
    renderPage("?code=ktrmdqwx");
    const field = await screen.findByLabelText<HTMLInputElement>("Code");
    expect(field.value).toBe("KTRM-DQWX");
    expect(window.location.pathname).toBe("/start-session");
    expect(window.location.search).toBe("");
    expect(mocks.verify).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await screen.findByText("scout");
    expect(mocks.verify).toHaveBeenCalledWith("KTRM-DQWX", "org-1");
  });

  it("drops a link's value that is not shaped like a code, and still cleans the address", async () => {
    renderPage("?code=%3Cscript%3Ealert(1)%3C%2Fscript%3E");
    const field = await screen.findByLabelText<HTMLInputElement>("Code");
    expect(field.value).toBe("");
    expect(window.location.search).toBe("");
  });

  // The session names no organization when the address names none, as on
  // this page. The page then takes the person's first.
  it("with no organization named by the sign-in, uses the person's only one", async () => {
    mocks.me.mockResolvedValue(me([org("org-1", "Acme")], null));
    renderPage();
    await enterCode();
    await screen.findByText("Research");
    expect(mocks.verify).toHaveBeenCalledWith("ktrm-dqwx", "org-1");
    expect(mocks.vaults).toHaveBeenCalledWith("org-1");
  });

  it("a person in no organization is told to join one, and no code is checked", async () => {
    mocks.me.mockResolvedValue(me([], null));
    renderPage();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Join an organization first");
    expect(screen.queryByLabelText("Code")).toBeNull();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.vaults).not.toHaveBeenCalled();
  });
});

describe("codeFromLink", () => {
  it.each([
    ["KTRM-DQWX", "KTRM-DQWX"],
    ["ktrmdqwx", "KTRM-DQWX"],
    [" ktrm-dqwx ", "KTRM-DQWX"],
    [null, ""],
    ["", ""],
    ["KTRM", ""],
    ["KTRM-DQWX-EXTRA", ""],
    ["<b>KTRM</b>", ""],
    ["KTRM DQWX", ""],
  ])("%j reads as %j", (raw, shown) => {
    expect(codeFromLink(raw)).toBe(shown);
  });
});
