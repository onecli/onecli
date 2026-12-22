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
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Me } from "@/lib/api/me";
import type { App } from "@/lib/api/v2-apps";
import type { ClaimedSignup, SignupClaim } from "@/lib/api/v2-signups";
import { stubMatchMedia } from "@/test/match-media";

/**
 * The claim page, step by step, against the API's answers. The API is
 * stood in for at `apiFetch`, under the typed clients, so every request the
 * page sends is on record: its address, its headers and its body.
 */

const auth = vi.hoisted(() => ({ isAuthenticated: false, isLoading: false }));
vi.mock("@/providers/auth-provider", () => ({ useAuth: () => auth }));

const router = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => router }));

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

const { ClaimPage } = await import("./claim-page");
const { default: Loading } = await import("../loading");
const {
  CODE_QUESTION,
  CODE_NOT_YOURS,
  DETAILS_LABEL,
  MANAGE_LABEL,
  MANAGE_NOTE,
  MANAGE_USE_ONLY,
  NAMES_NOTE,
  NO_SUCH_CODE,
} = await import("./claim-words");

const TOKEN = `oc_claim_${"Ab3".repeat(14)}Z`;
const CODE = "KTRM-DQWX";

const SIGNUP: SignupClaim = {
  id: "su1",
  status: "unclaimed",
  name: "build-box",
  kind: "claude",
  useOnly: false,
  computer: "person",
  createdAt: "2026-12-15T10:00:00.000Z",
  expiresAt: "2026-12-22T10:00:00.000Z",
  code: CODE,
  email: null,
  services: [
    { name: "github", kind: "app" },
    { name: "api.stripe.com", kind: "host" },
  ],
  claimedAt: null,
  claimedBy: null,
};

const CLAIMED: ClaimedSignup = {
  id: "su1",
  status: "claimed",
  organizationId: "org-1",
  vaultId: "v1",
  claimedAs: "device",
  identity: { id: "d1", kind: "device", name: "build-box" },
  manages: true,
  replaceKey: false,
  services: [
    { name: "github", kind: "app", label: "GitHub", state: "asked" },
    {
      name: "api.stripe.com",
      kind: "host",
      label: "api.stripe.com",
      state: "asked",
    },
  ],
};

const GITHUB: App = {
  id: "github",
  name: "GitHub",
  description: "Code.",
  icon: "/icons/github.svg",
  darkIcon: null,
  connection: "oauth",
  database: false,
  setup: "ready",
  available: true,
};

const org = (id: string, name: string): Me["organizations"][number] => ({
  id,
  name,
  slug: id,
  role: "owner",
  logoUrl: null,
});

const me = (organizations: Me["organizations"]): Me => ({
  user: {
    id: "u1",
    email: "guy@example.com",
    name: null,
    signsInWithEmail: false,
  },
  organizations,
  activeOrganizationId: null,
});

const json = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(body), { status, headers });

const refusal = (
  status: number,
  code: string,
  message: string,
  headers: HeadersInit = {},
  details: { field: string; issue: string; message: string }[] = [],
) =>
  json(
    { error: { code, message, details, requestId: "req-1" } },
    status,
    headers,
  );

/** The API's 403 for a sign-up bound to another address. */
const BOUND =
  "This sign-up is for g***@example.com. Sign in with that address to claim it.";
const boundRefusal = () =>
  refusal(403, "forbidden", BOUND, {}, [
    { field: "email", issue: "bound_elsewhere", message: BOUND },
  ]);

/** What the API answers, by method and path. A test replaces a line. */
type Answer = () => Response | Promise<Response>;
const api: Record<string, Answer> = {};

interface VaultRow {
  name: string;
  canManage?: boolean;
  createdByYou?: boolean;
  createdAt?: string;
}

/** The person's vaults, `v1` on: made by them and managed unless said. */
const vaultRows = (...rows: (string | VaultRow)[]) =>
  json({
    data: rows.map((row, i) => {
      const r = typeof row === "string" ? { name: row } : row;
      return {
        id: `v${i + 1}`,
        name: r.name,
        canManage: r.canManage ?? true,
        createdByYou: r.createdByYou ?? true,
        createdAt: r.createdAt ?? `2026-0${i + 1}-01T00:00:00.000Z`,
      };
    }),
    nextCursor: null,
  });

/** A vault's services: one GitHub app and one plain key. */
const serviceRows = () =>
  json({
    data: [
      { id: "s1", kind: "app", app: "github", name: "sam@acme.com" },
      { id: "s2", kind: "api_key", app: null, name: "Stripe" },
    ],
    nextCursor: null,
  });

const answerAll = () => {
  for (const key of Object.keys(api)) delete api[key];
  api["POST /v2/signups/lookup"] = () => json(SIGNUP);
  api["POST /v2/signups/verify"] = () =>
    json({ ...SIGNUP, email: "g***@example.com" });
  api["POST /v2/signups/su1/claim"] = () => json(CLAIMED);
  api["GET /v2/me"] = () => json(me([org("org-1", "Acme")]));
  api["GET /v2/vaults"] = () => vaultRows("Research");
  api["GET /v2/apps"] = () => json({ data: [GITHUB], nextCursor: null });
  api["GET /v2/vaults/v1/services"] = () =>
    json({ data: [], nextCursor: null });
};

interface Sent {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
}

/** Every request the page sent, in order. */
const sent = (): Sent[] =>
  apiFetch.mock.calls.map(([path, init]) => ({
    method: init?.method ?? "GET",
    path,
    headers: new Headers(init?.headers),
    body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
  }));

const sentTo = (method: string, path: string): Sent[] =>
  sent().filter(
    (call) => call.method === method && call.path.split("?")[0] === path,
  );

const open = (address: string) =>
  window.history.replaceState(null, "", address);

const renderPage = (address = `/claim#${TOKEN}`) => {
  open(address);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(<ClaimPage />, {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    ),
  });
};

const approveButton = () =>
  screen.findByRole<HTMLButtonElement>("button", {
    name: "Approve this agent",
  });

const manageSwitch = () =>
  screen.findByRole<HTMLButtonElement>("switch", { name: MANAGE_LABEL });

const detailsButton = () =>
  screen.findByRole<HTMLButtonElement>("button", { name: DETAILS_LABEL });

/** Opens the folded details: what the agent says of itself. */
const openDetails = async () => {
  await userEvent.click(await detailsButton());
};

/** Picks one of a menu (Organization, Vault) by its words. */
const choose = async (menu: string, option: string) => {
  await userEvent.click(await screen.findByRole("combobox", { name: menu }));
  await userEvent.click(await screen.findByRole("option", { name: option }));
};

/** The open menu's options, in order, by the names a screen reader reads:
 *  a vault's tile is drawn, not read. */
const expectOptions = async (names: readonly string[]) => {
  const options = await screen.findAllByRole("option");
  expect(options).toHaveLength(names.length);
  options.forEach((option, i) => expect(option).toHaveAccessibleName(names[i]));
};

const FIELD = /code your agent shows/;

const typeCode = async (code = "ktrm-dqwx") => {
  fireEvent.change(await screen.findByLabelText(FIELD), {
    target: { value: code },
  });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
};

beforeEach(() => {
  stubMatchMedia();
  Element.prototype.scrollIntoView = vi.fn();
  Element.prototype.hasPointerCapture = vi.fn(() => false);
  auth.isAuthenticated = false;
  auth.isLoading = false;
  answerAll();
  apiFetch.mockImplementation(async (path, init) => {
    const answer = api[`${init?.method ?? "GET"} ${path.split("?")[0] ?? ""}`];
    if (!answer) throw new Error(`The page sent an unexpected ${path}`);
    return answer();
  });
});

afterEach(() => {
  apiFetch.mockReset();
  router.replace.mockReset();
  sessionStorage.clear();
  localStorage.clear();
  open("/");
});

describe("the claim page, before any sign-in", () => {
  it("shows the code to compare first, with what to do when it is not the same, and folds the rest", async () => {
    renderPage();
    expect(await screen.findByText(CODE)).toBeInTheDocument();
    // One heading: the page's own. The card holds no title of its own.
    expect(screen.getAllByRole("heading").map((h) => h.textContent)).toEqual([
      "Approve your agent",
    ]);
    expect(screen.getByText(CODE_QUESTION)).toBeInTheDocument();
    expect(screen.getByText(CODE_NOT_YOURS)).toBeInTheDocument();
    // The details start folded: no names and no dates at a glance.
    const details = await detailsButton();
    expect(details).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("build-box")).toBeNull();
    expect(screen.queryByText("15 Dec 2026")).toBeNull();
    await openDetails();
    expect(details).toHaveAttribute("aria-expanded", "true");
    // Since when, and when the link stops.
    expect(screen.getByText("15 Dec 2026").closest("div")).toHaveTextContent(
      /^Asked/,
    );
    expect(screen.getByText("22 Dec 2026").closest("div")).toHaveTextContent(
      /^Expires/,
    );
    // Read with the link alone: nobody is signed in, and nothing else is
    // asked of the API.
    expect(sent().map((call) => `${call.method} ${call.path}`)).toEqual([
      "POST /v2/signups/lookup",
    ]);
  });

  it("shows the machine and the agent as the agent's own words, as text", async () => {
    api["POST /v2/signups/lookup"] = () =>
      json({
        ...SIGNUP,
        name: '<a href="https://evil.example">Your bank</a>',
        kind: "claude",
      });
    const { container } = renderPage();
    await openDetails();
    const name = await screen.findByText(
      '<a href="https://evil.example">Your bank</a>',
    );
    // Each under a term, with a line that says the agent chose them.
    expect(name.closest("div")).toHaveTextContent(/^Name/);
    expect(screen.getByText("Claude Code").closest("div")).toHaveTextContent(
      /^Agent/,
    );
    expect(screen.getByText(NAMES_NOTE)).toBeInTheDocument();
    // Never markup, never a link, and in no heading.
    expect(container.querySelector('a[href*="evil.example"]')).toBeNull();
    for (const heading of screen.getAllByRole("heading"))
      expect(heading.textContent).not.toMatch(/bank|claude/i);
  });

  it("says what it asks for: an app by its id, a host as that host", async () => {
    renderPage();
    await openDetails();
    expect(await screen.findByText("github")).toBeInTheDocument();
    expect(screen.getByText("api.stripe.com").parentElement).toHaveTextContent(
      "A key that will be sent to api.stripe.com",
    );
    expect(
      screen.getByRole("list", { name: "Wants to connect" }),
    ).toBeInTheDocument();
    // The catalogue needs a sign-in: it is not asked for here.
    expect(sentTo("GET", "/v2/apps")).toEqual([]);
  });

  it("says which address the sign-up is bound to, masked", async () => {
    api["POST /v2/signups/lookup"] = () =>
      json({ ...SIGNUP, email: "g***@example.com" });
    renderPage();
    await openDetails();
    expect(
      (await screen.findByText("g***@example.com")).closest("div"),
    ).toHaveTextContent(/^Only for/);
  });

  it("shows no country, and nothing the answer does not hold", async () => {
    api["POST /v2/signups/lookup"] = () =>
      json({ ...SIGNUP, name: null, kind: null, services: [] });
    renderPage();
    await screen.findByText(CODE);
    await openDetails();
    expect(screen.queryByText(/country|from /i)).toBeNull();
    expect(screen.queryByText("Name")).toBeNull();
    expect(screen.queryByText("Agent")).toBeNull();
    expect(screen.queryByText(NAMES_NOTE)).toBeNull();
    expect(screen.queryByText("Wants to connect")).toBeNull();
  });

  it("takes the token off the address, and keeps it out of every query, header and other store", async () => {
    renderPage();
    await screen.findByText(CODE);
    expect(window.location.href).toBe(`${window.location.origin}/claim`);
    expect(document.cookie).not.toContain("oc_claim_");
    expect(JSON.stringify({ ...localStorage })).not.toContain("oc_claim_");
    expect(document.body.innerHTML).not.toContain("oc_claim_");
    for (const call of sent()) {
      expect(call.path).not.toContain("oc_claim_");
      expect([...call.headers.values()].join(" ")).not.toContain("oc_claim_");
    }
    expect(sentTo("POST", "/v2/signups/lookup")[0]?.body).toEqual({
      claimToken: TOKEN,
    });
  });

  it("sends a signed-out person to sign in, and parks the page's path alone", async () => {
    renderPage();
    const signIn = await screen.findByRole("link", {
      name: "Sign in to continue",
    });
    expect(signIn).toHaveAttribute("href", "/auth/login");
    // No choice and no Approve before a sign-in.
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    signIn.addEventListener("click", (event) => event.preventDefault());
    fireEvent.click(signIn);
    expect(localStorage.getItem("postAuthCallbackUrl")).toBe("/claim");
    expect(sentTo("POST", "/v2/signups/su1/claim")).toEqual([]);
  });

  it("draws the page's own shape while it loads", () => {
    auth.isLoading = true;
    renderPage();
    expect(screen.getByText("Loading")).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalled();
  });

  it("has a loading boundary of the same shape beside the page", () => {
    render(<Loading />);
    expect(screen.getByText("Loading")).toBeInTheDocument();
    expect(screen.queryByRole("heading")).toBeNull();
  });
});

describe("the claim page, back from signing in", () => {
  beforeEach(() => {
    auth.isAuthenticated = true;
  });

  // The link was opened signed out, in this tab. Sign-in comes back to
  // `/claim` alone.
  const comeBack = async () => {
    auth.isAuthenticated = false;
    const first = renderPage();
    await screen.findByText(CODE);
    first.unmount();
    auth.isAuthenticated = true;
    return renderPage("/claim");
  };

  it("still knows the link, and goes on to the choices", async () => {
    await comeBack();
    await screen.findByRole("combobox", { name: "Vault" });
    expect(await approveButton()).toBeEnabled();
    expect(screen.getByText(CODE)).toBeInTheDocument();
    expect(sentTo("POST", "/v2/signups/lookup").map((c) => c.body)).toEqual([
      { claimToken: TOKEN },
      { claimToken: TOKEN },
    ]);
    expect(screen.queryByLabelText(FIELD)).toBeNull();
  });

  it("names the one organization and the one vault, with the switch on", async () => {
    renderPage();
    const toggle = await manageSwitch();
    expect(toggle).toBeChecked();
    expect(toggle).toHaveAccessibleDescription(MANAGE_NOTE);
    expect(
      await screen.findByRole("combobox", { name: "Vault" }),
    ).toHaveTextContent("Research");
    // One organization: nothing to pick there.
    expect(screen.queryByRole("combobox", { name: "Organization" })).toBeNull();
    expect(screen.getByText("build-box runs on your computer")).toBeTruthy();
    expect(screen.getByText("guy@example.com")).toBeInTheDocument();
    // Signed in, an asked app shows as the catalogue names it. Opening the
    // fold, inside the form, approves nothing.
    await openDetails();
    expect(await screen.findByText("GitHub")).toBeInTheDocument();
    expect(sentTo("POST", "/v2/signups/su1/claim")).toEqual([]);
    expect(
      sentTo("GET", "/v2/vaults")[0]?.headers.get("X-Organization-Id"),
    ).toBe("org-1");
  });

  it("approves in the organization, with the token in the body, and goes on to the vault's services", async () => {
    renderPage();
    await screen.findByRole("combobox", { name: "Vault" });
    fireEvent.click(await approveButton());
    expect(
      await screen.findByRole("heading", { level: 1, name: "Agent approved" }),
    ).toBeInTheDocument();
    const [claim] = sentTo("POST", "/v2/signups/su1/claim");
    expect(claim?.body).toEqual({
      claimToken: TOKEN,
      as: "device",
      vault: { id: "v1" },
      manage: true,
    });
    expect(claim?.headers.get("X-Organization-Id")).toBe("org-1");
    expect(claim?.path).toBe("/v2/signups/su1/claim");
    expect(router.replace).toHaveBeenCalledWith("/o/org-1/v/v1/services");
    expect(screen.getByRole("status")).toHaveTextContent(
      "build-box is now one of your devices. It can manage OneCLI as you.",
    );
    expect(
      screen.getByRole("link", { name: "Go to the vault’s services" }),
    ).toHaveAttribute("href", "/o/org-1/v/v1/services");
    // The link is used: its token is kept nowhere.
    expect(sessionStorage.length).toBe(0);
  });

  it("sends the switch as the person left it", async () => {
    api["POST /v2/signups/su1/claim"] = () =>
      json({ ...CLAIMED, manages: false });
    renderPage();
    await screen.findByRole("combobox", { name: "Vault" });
    fireEvent.click(await manageSwitch());
    expect(await manageSwitch()).not.toBeChecked();
    fireEvent.click(await approveButton());
    expect(await screen.findByRole("status")).toHaveTextContent(
      "It can only use your services.",
    );
    expect(sentTo("POST", "/v2/signups/su1/claim")[0]?.body).toMatchObject({
      manage: false,
    });
  });

  it("starts the switch off, and holds it there, for a sign-up that asked to use only", async () => {
    api["POST /v2/signups/lookup"] = () => json({ ...SIGNUP, useOnly: true });
    renderPage();
    const toggle = await manageSwitch();
    expect(toggle).not.toBeChecked();
    expect(toggle).toBeDisabled();
    expect(toggle).toHaveAccessibleDescription(MANAGE_USE_ONLY);
    await screen.findByRole("combobox", { name: "Vault" });
    fireEvent.click(await approveButton());
    await screen.findByRole("heading", { level: 1, name: "Agent approved" });
    expect(sentTo("POST", "/v2/signups/su1/claim")[0]?.body).toMatchObject({
      manage: false,
    });
  });

  it("with several organizations, claims in the one picked and reads its vaults", async () => {
    api["GET /v2/me"] = () =>
      json(me([org("org-1", "Acme"), org("org-2", "Globex")]));
    renderPage();
    await choose("Organization", "Globex");
    await waitFor(() =>
      expect(
        sentTo("GET", "/v2/vaults").map((c) =>
          c.headers.get("X-Organization-Id"),
        ),
      ).toEqual(["org-1", "org-2"]),
    );
    fireEvent.click(await approveButton());
    await screen.findByRole("heading", { level: 1, name: "Agent approved" });
    expect(
      sentTo("POST", "/v2/signups/su1/claim")[0]?.headers.get(
        "X-Organization-Id",
      ),
    ).toBe("org-2");
  });

  it("starts on the oldest vault the person made, and offers a new one", async () => {
    api["GET /v2/vaults"] = () =>
      vaultRows(
        {
          name: "Shared",
          createdByYou: false,
          createdAt: "2025-01-01T00:00:00.000Z",
        },
        { name: "Newer", createdAt: "2026-06-01T00:00:00.000Z" },
        { name: "Mine", createdAt: "2026-02-01T00:00:00.000Z" },
      );
    renderPage();
    expect(
      await screen.findByRole("combobox", { name: "Vault" }),
    ).toHaveTextContent("Mine");
    await userEvent.click(screen.getByRole("combobox", { name: "Vault" }));
    await expectOptions(["Shared", "Newer", "Mine", "New vault for build-box"]);
    // The new vault is the making of one, not a vault of that name: apart
    // under a rule, with no tile of its own.
    const made = screen.getByRole("option", {
      name: "New vault for build-box",
    });
    expect(made.previousElementSibling).toHaveAttribute(
      "data-slot",
      "select-separator",
    );
    expect(within(made).queryByText("N")).toBeNull();
    expect(
      within(screen.getByRole("option", { name: "Mine" })).getByText("M"),
    ).toHaveAttribute("aria-hidden", "true");
  });

  // A tile's letter is drawn in the option: typing reads the name alone.
  // Read with the letter, "sc" would find nothing and stay on Shared.
  it("finds a vault by typing its name, past its tile's letter", async () => {
    api["GET /v2/vaults"] = () =>
      vaultRows(
        { name: "Shared", createdByYou: false },
        { name: "Scratch", createdByYou: false },
        "Mine",
      );
    renderPage();
    await userEvent.click(
      await screen.findByRole("combobox", { name: "Vault" }),
    );
    await screen.findByRole("listbox");
    await userEvent.keyboard("sc");
    expect(screen.getByRole("option", { name: "Scratch" })).toHaveFocus();
  });

  it("claims into a new vault named after the agent", async () => {
    renderPage();
    await choose("Vault", "New vault for build-box");
    fireEvent.click(await approveButton());
    await screen.findByRole("heading", { level: 1, name: "Agent approved" });
    expect(sentTo("POST", "/v2/signups/su1/claim")[0]?.body).toMatchObject({
      vault: { new: true },
    });
  });

  it("starts on a new vault when the person made none", async () => {
    api["GET /v2/vaults"] = () => vaultRows();
    renderPage();
    expect(
      await screen.findByRole("combobox", { name: "Vault" }),
    ).toHaveTextContent("New vault for build-box");
    fireEvent.click(await approveButton());
    await screen.findByRole("heading", { level: 1, name: "Agent approved" });
    expect(sentTo("POST", "/v2/signups/su1/claim")[0]?.body).toMatchObject({
      vault: { new: true },
    });
  });

  // The vaults come a page at a time, the oldest first. A vault the person
  // made on a later page is offered, but never replaces what the field
  // already showed: the claim goes where the person looked.
  it("keeps the vault it shows when a later page brings one the person made", async () => {
    let release: (answer: Response) => void = () => undefined;
    const later = new Promise<Response>((resolve) => {
      release = resolve;
    });
    let reads = 0;
    api["GET /v2/vaults"] = () => {
      reads += 1;
      return reads === 1
        ? json({
            data: [
              {
                id: "v1",
                name: "Shared",
                canManage: true,
                createdByYou: false,
              },
            ],
            nextCursor: "c1",
          })
        : later;
    };
    renderPage();
    const field = await screen.findByRole("combobox", { name: "Vault" });
    expect(field).toHaveTextContent("New vault for build-box");
    await waitFor(() => expect(sentTo("GET", "/v2/vaults")).toHaveLength(2));
    release(
      json({
        data: [{ id: "v2", name: "Mine", canManage: true, createdByYou: true }],
        nextCursor: null,
      }),
    );
    await userEvent.click(field);
    expect(await screen.findByRole("option", { name: "Mine" })).toBeTruthy();
    await userEvent.keyboard("{Escape}");
    expect(field).toHaveTextContent("New vault for build-box");
    fireEvent.click(await approveButton());
    await screen.findByRole("heading", { level: 1, name: "Agent approved" });
    expect(sentTo("POST", "/v2/signups/su1/claim")[0]?.body).toMatchObject({
      vault: { new: true },
    });
  });

  it("shows one row of what the agent will use in the vault picked", async () => {
    api["GET /v2/vaults/v1/services"] = serviceRows;
    renderPage();
    const row = await screen.findByText("build-box will use:");
    const logos = within(row.parentElement!).getAllByRole("listitem");
    expect(logos.map((li) => li.textContent)).toEqual([
      "GitHub: sam@acme.com",
      expect.stringContaining("Stripe"),
    ]);
    // A new vault holds nothing yet: no row.
    await choose("Vault", "New vault for build-box");
    expect(screen.queryByText("build-box will use:")).toBeNull();
  });

  it("claims an agent on its own computer as a machine, in a vault the person manages", async () => {
    api["POST /v2/signups/lookup"] = () =>
      json({ ...SIGNUP, computer: "agent" });
    api["GET /v2/vaults"] = () =>
      vaultRows("Research", { name: "Theirs", canManage: false });
    api["POST /v2/signups/su1/claim"] = () =>
      json({
        ...CLAIMED,
        claimedAs: "machine",
        identity: { id: "m1", kind: "machine", name: "build-box" },
        manages: false,
      });
    renderPage();
    expect(
      await screen.findByText("build-box runs on its own computer"),
    ).toBeInTheDocument();
    // A machine never manages: no switch.
    expect(screen.queryByRole("switch")).toBeNull();
    // Only the vaults the person manages, and a new one.
    await userEvent.click(
      await screen.findByRole("combobox", { name: "Vault" }),
    );
    await expectOptions(["Research", "New vault for build-box"]);
    await userEvent.click(screen.getByRole("option", { name: "Research" }));
    fireEvent.click(await approveButton());
    expect(await screen.findByRole("status")).toHaveTextContent(
      "build-box is now a machine of the vault.",
    );
    expect(sentTo("POST", "/v2/signups/su1/claim")[0]?.body).toEqual({
      claimToken: TOKEN,
      as: "machine",
      vault: { id: "v1" },
      name: "build-box",
    });
  });

  it("switches a person's-computer agent to a machine, named in Advanced", async () => {
    renderPage();
    await screen.findByText("build-box runs on your computer");
    await userEvent.click(screen.getByRole("button", { name: "Advanced" }));
    await userEvent.click(
      screen.getByRole("radio", { name: "Its own computer" }),
    );
    expect(screen.getByText("build-box runs on its own computer")).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    const name = screen.getByLabelText("Machine name");
    expect(name).toHaveValue("build-box");
    await userEvent.clear(name);
    await userEvent.type(name, "Muse");
    fireEvent.click(await approveButton());
    await screen.findByRole("heading", { level: 1, name: "Agent approved" });
    expect(sentTo("POST", "/v2/signups/su1/claim")[0]?.body).toEqual({
      claimToken: TOKEN,
      as: "machine",
      vault: { id: "v1" },
      name: "Muse",
    });
  });

  it("switches an agent on its own computer to one of the person's devices", async () => {
    api["POST /v2/signups/lookup"] = () =>
      json({ ...SIGNUP, computer: "agent" });
    renderPage();
    await screen.findByText("build-box runs on its own computer");
    await userEvent.click(screen.getByRole("button", { name: "Advanced" }));
    await userEvent.click(screen.getByRole("radio", { name: "My computer" }));
    expect(await manageSwitch()).toBeChecked();
    expect(screen.queryByLabelText("Machine name")).toBeNull();
    fireEvent.click(await approveButton());
    await screen.findByRole("heading", { level: 1, name: "Agent approved" });
    expect(sentTo("POST", "/v2/signups/su1/claim")[0]?.body).toEqual({
      claimToken: TOKEN,
      as: "device",
      vault: { id: "v1" },
      manage: true,
    });
  });

  it("says which address the sign-up is bound to when it is another one", async () => {
    api["POST /v2/signups/lookup"] = () =>
      json({ ...SIGNUP, email: "g***@example.com" });
    api["POST /v2/signups/su1/claim"] = boundRefusal;
    renderPage();
    await screen.findByRole("combobox", { name: "Vault" });
    fireEvent.click(await approveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This sign-up is for g***@example.com. Sign in with that address, or ask your agent to change it. An address you have not confirmed does not count.",
    );
    // Nothing was claimed: the person can sign in again and come back.
    expect(await approveButton()).toBeEnabled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("keeps the API's words for a machine on a vault the person does not manage", async () => {
    api["POST /v2/signups/lookup"] = () =>
      json({ ...SIGNUP, email: "g***@example.com" });
    api["POST /v2/signups/su1/claim"] = () =>
      refusal(
        403,
        "forbidden",
        "You don't have permission to manage this vault",
      );
    renderPage();
    await screen.findByRole("combobox", { name: "Vault" });
    fireEvent.click(await approveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "You don't have permission to manage this vault",
    );
  });

  it("shows the API's own words for any other refusal", async () => {
    api["POST /v2/signups/su1/claim"] = () =>
      refusal(404, "not_found", "Not a live claim link.");
    renderPage();
    await screen.findByRole("combobox", { name: "Vault" });
    fireEvent.click(await approveButton());
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not a live claim link.",
    );
  });
});

describe("the claim page, by the mailed link", () => {
  it("asks a signed-out person to sign in first, and looks nothing up", async () => {
    renderPage("/claim");
    expect(
      await screen.findByRole("link", { name: "Sign in to continue" }),
    ).toHaveAttribute("href", "/auth/login");
    expect(screen.getByText(/the address our mail was sent to/)).toBeTruthy();
    expect(screen.queryByLabelText(FIELD)).toBeNull();
    // Nothing was asked of the API.
    expect(sent()).toEqual([]);
  });

  it("draws the page's own shape while it reads who is signed in", () => {
    auth.isLoading = true;
    renderPage("/claim");
    expect(screen.getByText("Loading")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Sign in/ })).toBeNull();
  });

  describe("signed in", () => {
    beforeEach(() => {
      auth.isAuthenticated = true;
    });

    it("asks for the code, then shows what is asked without the code again", async () => {
      renderPage("/claim");
      await typeCode();
      expect(await detailsButton()).toBeInTheDocument();
      const verified = sentTo("POST", "/v2/signups/verify")[0];
      expect(verified?.body).toEqual({ code: "ktrm-dqwx" });
      // By the person alone: the look-up names no organization.
      expect(verified?.headers.has("X-Organization-Id")).toBe(false);
      expect(sentTo("POST", "/v2/signups/lookup")).toEqual([]);
      // The person typed it: there is nothing to compare.
      expect(screen.queryByText(CODE_QUESTION)).toBeNull();
      expect(screen.queryByText(CODE)).toBeNull();
    });

    it("claims with the code the person typed, and never a token", async () => {
      renderPage("/claim");
      await typeCode();
      await screen.findByRole("combobox", { name: "Vault" });
      fireEvent.click(await approveButton());
      await screen.findByRole("heading", { level: 1, name: "Agent approved" });
      expect(sentTo("POST", "/v2/signups/su1/claim")[0]?.body).toEqual({
        code: "ktrm-dqwx",
        as: "device",
        vault: { id: "v1" },
        manage: true,
      });
      for (const call of sent()) expect(call.path).not.toMatch(/ktrm/i);
    });

    it("says one sentence for a code that finds nothing, and keeps the field", async () => {
      api["POST /v2/signups/verify"] = () =>
        refusal(404, "not_found", "Not a live code for your address.");
      renderPage("/claim");
      await typeCode("AAAA-BBBB");
      expect(await screen.findByRole("alert")).toHaveTextContent(NO_SUCH_CODE);
      expect(screen.getByLabelText(FIELD)).toHaveAttribute(
        "aria-invalid",
        "true",
      );
      expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    });

    it("locks the field after too many wrong codes, for the wait the API names", async () => {
      api["POST /v2/signups/verify"] = () =>
        refusal(429, "rate_limited", "Too many wrong codes. Try again later.", {
          "Retry-After": "120",
        });
      renderPage("/claim");
      await typeCode("AAAA-BBBB");
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Too many wrong codes. Try again later.",
      );
      const go = screen.getByRole("button", { name: "Continue" });
      expect(go).toBeDisabled();
      // Enter sends nothing either.
      fireEvent.submit(screen.getByLabelText(FIELD).closest("form")!);
      expect(sentTo("POST", "/v2/signups/verify")).toHaveLength(1);
    });

    it("says who is signed in, since the code only answers to that address", async () => {
      renderPage("/claim");
      await screen.findByLabelText(FIELD);
      expect(await screen.findByText("guy@example.com")).toBeInTheDocument();
    });
  });
});

describe("the claim page, at a link that leads nowhere", () => {
  const deadEnd = () =>
    screen.findByRole("heading", {
      level: 1,
      name: "This link does not work",
    });

  it("is a dead end with what to tell the agent, and forgets the token", async () => {
    api["POST /v2/signups/lookup"] = () =>
      refusal(404, "not_found", "Not a live claim link.");
    renderPage();
    expect(await deadEnd()).toBeInTheDocument();
    expect(screen.getByText("onecli signup")).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Sign in/ })).toBeNull();
    await waitFor(() => expect(sessionStorage.length).toBe(0));
    expect(window.location.hash).toBe("");
  });

  it("is the same dead end on a 404 with no /v2 body, not a crash", async () => {
    api["POST /v2/signups/lookup"] = () =>
      new Response("Not Found", { status: 404 });
    renderPage();
    expect(await deadEnd()).toBeInTheDocument();
  });

  it("is a dead end for a fragment that is no token, with nothing sent", async () => {
    renderPage("/claim#oc_claim_cut");
    expect(await deadEnd()).toBeInTheDocument();
    expect(apiFetch).not.toHaveBeenCalled();
    expect(window.location.hash).toBe("");
  });

  it("says who claimed, and when, for a link that was used", async () => {
    api["POST /v2/signups/lookup"] = () =>
      json({
        ...SIGNUP,
        status: "claimed",
        expiresAt: null,
        claimedAt: "2026-12-16T09:00:00.000Z",
        claimedBy: "g***@example.com",
      });
    auth.isAuthenticated = true;
    renderPage();
    expect(
      await screen.findByRole("heading", {
        level: 1,
        name: "This agent is already approved",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("g***@example.com approved it on 16 Dec 2026."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Approve/ })).toBeNull();
    await waitFor(() => expect(sessionStorage.length).toBe(0));
  });

  it("offers to try again when the link could not be read at all", async () => {
    api["POST /v2/signups/lookup"] = () =>
      refusal(503, "unavailable", "Try again.");
    renderPage();
    expect(
      await screen.findByText("Could not load this link"),
    ).toBeInTheDocument();
    api["POST /v2/signups/lookup"] = () => json(SIGNUP);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText(CODE)).toBeInTheDocument();
    // The token outlived the failure: it is still the link.
    expect(sentTo("POST", "/v2/signups/lookup")[1]?.body).toEqual({
      claimToken: TOKEN,
    });
  });
});
