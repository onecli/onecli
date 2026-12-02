// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/api/me";
import type { AgentSignup } from "@/lib/api/v2-agent-signups";
import { ConnectAgentPage } from "./connect-agent-page";

interface VaultRow {
  id: string;
  name: string;
  itemCount: number;
}

const mocks = vi.hoisted(() => ({
  me: vi.fn<() => Promise<Me>>(),
  verify: vi.fn<(code: string, org: string) => Promise<AgentSignup>>(),
  approve:
    vi.fn<
      (
        id: string,
        code: string,
        vault: string,
        org: string,
      ) => Promise<AgentSignup>
    >(),
  deny: vi.fn<
    (id: string, code: string, org: string) => Promise<AgentSignup>
  >(),
  vaults:
    vi.fn<
      (org: string) => Promise<{ data: VaultRow[]; nextCursor: string | null }>
    >(),
  personalVault: vi.fn<(org: string) => Promise<VaultRow | null>>(),
}));

vi.mock("@/lib/api/me", () => ({ get: mocks.me }));
vi.mock("@/lib/api/v2-agent-signups", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("@/lib/api/v2-agent-signups")>();
  return {
    ...real,
    verify: mocks.verify,
    approve: mocks.approve,
    deny: mocks.deny,
    vaults: mocks.vaults,
    personalVault: mocks.personalVault,
  };
});

const SIGNUP: AgentSignup = {
  id: "s1",
  name: "scout",
  runtime: "docker",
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

const vault = (id: string, name: string, itemCount: number): VaultRow => ({
  id,
  name,
  itemCount,
});

const renderPage = () => {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<ConnectAgentPage />, {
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

describe("ConnectAgentPage", () => {
  beforeEach(() => {
    for (const mock of Object.values(mocks)) mock.mockReset();
    mocks.me.mockResolvedValue(me([org("org-1", "Acme")]));
    mocks.verify.mockResolvedValue(SIGNUP);
    mocks.approve.mockResolvedValue(SIGNUP);
    mocks.deny.mockResolvedValue(SIGNUP);
    mocks.vaults.mockResolvedValue({
      data: [vault("v1", "Research", 3), vault("v2", "Staging", 1)],
      nextCursor: null,
    });
    // People from before personal vaults have none.
    mocks.personalVault.mockResolvedValue(null);
  });

  afterEach(() => {
    cleanup();
  });

  it("marks the step the person is on: Code, then Vault, then Done", async () => {
    renderPage();
    const current = () =>
      document.querySelector('[aria-current="step"]')?.textContent ?? "";
    await screen.findByLabelText("Code");
    expect(current()).toBe("1Code");
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      "Connect an agent",
    );
    await enterCode();
    await screen.findByText("scout");
    expect(current()).toBe("2Vault");
    // The vault list on screen means the step's effects have run, so its
    // mutation has a listener: a click before that settles the deny but
    // drops its onSuccess, and the page never reaches Done.
    await screen.findByText("Research");
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    await screen.findByText("Denied. Nothing was connected.");
    expect(current()).toBe("3Done");
  });

  it("shows the agent's name and runtime and the warning once the code is found", async () => {
    renderPage();
    await enterCode();
    expect(await screen.findByText("scout")).toBeTruthy();
    expect(screen.getByText("docker")).toBeTruthy();
    expect(screen.getByText("An agent asked to connect")).toBeTruthy();
    expect(screen.getByText(/deny it/)).toBeTruthy();
    expect(mocks.verify).toHaveBeenCalledWith("ktrm-dqwx", "org-1");
  });

  it("picks no vault for a person who can use several, and approve waits for a pick", async () => {
    renderPage();
    await enterCode();
    await screen.findByText("Research");
    expect(screen.queryByRole("radio", { checked: true })).toBeNull();
    expect(approveButton().disabled).toBe(true);
    expect(screen.queryByText(/will be able to use/)).toBeNull();

    fireEvent.click(screen.getByRole("radio", { name: "Research" }));
    expect(
      screen.getByText("This agent will be able to use 3 items."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Staging" }));
    expect(
      screen.getByText("This agent will be able to use 1 item."),
    ).toBeTruthy();
    expect(approveButton().disabled).toBe(false);
  });

  it("picks the vault for a person who can use exactly one", async () => {
    mocks.vaults.mockResolvedValue({
      data: [vault("v1", "Research", 0)],
      nextCursor: null,
    });
    renderPage();
    await enterCode();
    const only = await screen.findByRole("radio", { name: "Research" });
    expect(only.getAttribute("aria-checked")).toBe("true");
    expect(
      screen.getByText("This agent will be able to use 0 items."),
    ).toBeTruthy();
    expect(approveButton().disabled).toBe(false);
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

  it("picks the person's personal vault and lists it first, among several", async () => {
    const personal = vault("p1", "Personal", 4);
    mocks.vaults.mockResolvedValue({
      data: [vault("v1", "Research", 3), personal, vault("v2", "Staging", 1)],
      nextCursor: null,
    });
    mocks.personalVault.mockResolvedValue(personal);
    renderPage();
    await enterCode();
    const own = await screen.findByRole("radio", { name: "Personal" });
    await vi.waitFor(() =>
      expect(own.getAttribute("aria-checked")).toBe("true"),
    );
    expect(mocks.personalVault).toHaveBeenCalledWith("org-1");
    // First in the list, and listed once.
    expect(
      screen
        .getAllByRole("radio")
        .map((r) => r.closest("label")?.textContent ?? ""),
    ).toEqual(["Personal", "Research", "Staging"]);
    expect(approveButton().disabled).toBe(false);
    // Another pick still wins.
    fireEvent.click(screen.getByRole("radio", { name: "Staging" }));
    expect(
      screen
        .getByRole("radio", { name: "Staging" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    expect(own.getAttribute("aria-checked")).toBe("false");
  });

  it("picks the personal vault when the first page of a big organization leaves it out", async () => {
    mocks.vaults.mockResolvedValue({
      data: [vault("v1", "Research", 2)],
      nextCursor: "c2",
    });
    mocks.personalVault.mockResolvedValue(vault("p1", "Personal", 0));
    renderPage();
    await enterCode();
    const own = await screen.findByRole("radio", { name: "Personal" });
    await vi.waitFor(() =>
      expect(own.getAttribute("aria-checked")).toBe("true"),
    );
    expect(approveButton().disabled).toBe(false);
  });

  it("approves with the code, the picked vault and the organization, then says so", async () => {
    renderPage();
    await enterCode("KTRM-DQWX");
    fireEvent.click(await screen.findByRole("radio", { name: "Staging" }));
    fireEvent.click(approveButton());
    expect(
      await screen.findByText(/Approved\. scout connects to/),
    ).toBeTruthy();
    expect(mocks.approve).toHaveBeenCalledWith(
      "s1",
      "KTRM-DQWX",
      "v2",
      "org-1",
    );
    expect(mocks.deny).not.toHaveBeenCalled();
  });

  it("denies without a vault picked", async () => {
    renderPage();
    await enterCode("KTRM-DQWX");
    await screen.findByText("Research");
    fireEvent.click(screen.getByRole("button", { name: "Deny" }));
    expect(
      await screen.findByText("Denied. Nothing was connected."),
    ).toBeTruthy();
    expect(mocks.deny).toHaveBeenCalledWith("s1", "KTRM-DQWX", "org-1");
    expect(mocks.approve).not.toHaveBeenCalled();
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
    expect(alert.textContent).toContain("That code is not right");
    expect(screen.getByLabelText("Code")).toBeTruthy();
    expect(screen.queryByText("An agent asked to connect")).toBeNull();
  });

  it("a person in several organizations picks one, and the vaults follow it", async () => {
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
    fireEvent.click(await screen.findByRole("radio", { name: "Research" }));
    fireEvent.click(screen.getByRole("radio", { name: "Globex" }));
    // The vault picked in the first organization is not carried over.
    const only = await screen.findByRole("radio", { name: "Globex vault" });
    expect(only.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(approveButton());
    await screen.findByText(/Approved/);
    expect(mocks.approve).toHaveBeenCalledWith(
      "s1",
      "KTRM-DQWX",
      "g1",
      "org-2",
    );
  });

  it("never puts the code in the address", async () => {
    renderPage();
    await enterCode("KTRM-DQWX");
    await screen.findByText("Research");
    expect(window.location.href).not.toContain("KTRM");
  });

  // The session names no organization when the address names none, as on
  // this page. The page then takes the person's first.
  it("with no organization named by the session, uses the person's only one", async () => {
    mocks.me.mockResolvedValue(me([org("org-1", "Acme")], null));
    renderPage();
    await enterCode();
    await screen.findByText("Research");
    expect(mocks.verify).toHaveBeenCalledWith("ktrm-dqwx", "org-1");
    expect(mocks.vaults).toHaveBeenCalledWith("org-1");
  });

  it("with no organization named and several, uses the first, and the switcher still moves it", async () => {
    mocks.me.mockResolvedValue(
      me([org("org-1", "Acme"), org("org-2", "Globex")], null),
    );
    mocks.vaults.mockImplementation(async (organizationId) =>
      organizationId === "org-2"
        ? { data: [vault("g1", "Globex vault", 4)], nextCursor: null }
        : { data: [vault("v1", "Research", 3)], nextCursor: null },
    );
    renderPage();
    await enterCode("KTRM-DQWX");
    expect(mocks.verify).toHaveBeenCalledWith("KTRM-DQWX", "org-1");
    await screen.findByRole("radio", { name: "Research" });
    fireEvent.click(screen.getByRole("radio", { name: "Globex" }));
    await screen.findByRole("radio", { name: "Globex vault" });
    fireEvent.click(approveButton());
    await screen.findByText(/Approved/);
    expect(mocks.approve).toHaveBeenCalledWith(
      "s1",
      "KTRM-DQWX",
      "g1",
      "org-2",
    );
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
