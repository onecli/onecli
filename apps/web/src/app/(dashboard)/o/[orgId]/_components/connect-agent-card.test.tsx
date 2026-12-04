// @vitest-environment jsdom
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { signedInMemoryKey } from "@/hooks/use-remembered-sign-in";
import { buildConnectPrompt } from "@/lib/screens/onboarding/connect-prompt";
import { AuthContext, type AuthContextValue } from "@/providers/auth-provider";

vi.mock("@/lib/api-fetch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api-fetch")>()),
  API_ORIGIN: "https://api.example.test",
}));
vi.mock("@/lib/api/v2-vaults", () => ({
  pick: vi.fn(async () => ({ data: [], nextCursor: null })),
}));
const keysApi = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("@/lib/api/v2-keys", () => keysApi);
const meApi = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn() }));
vi.mock("@/lib/api/me", () => meApi);
// The page's organization, as the router names it.
vi.mock("next/navigation", () => ({ usePathname: () => "/o/o1" }));

const { ConnectAgentCard } = await import("./connect-agent-card");
const { ApiScopeProvider } = await import("@/providers/api-scope-provider");

const key = (createdVia: string, expiresAt: string | null = null) => ({
  id: "k1",
  name: "onecli login on a terminal",
  permissions: [],
  createdVia,
  createdAt: "2026-11-25T10:00:00.000Z",
  expiresAt,
  lastUsedAt: null,
});

beforeEach(() => {
  localStorage.clear();
  keysApi.list.mockReset().mockResolvedValue({ data: [], nextCursor: null });
  meApi.get.mockReset().mockResolvedValue({
    user: { id: "u1", name: "Dana Cohen", email: "d@x.test" },
  });
});

/** Who this browser is signed in as: what its memory is kept under. */
const signedInAs = (id: string): AuthContextValue => ({
  isAuthenticated: true,
  isLoading: false,
  user: { id, email: `${id}@x.test` },
  signIn: vi.fn(),
  signOut: vi.fn(),
});

const show = (person = "u1") => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <AuthContext.Provider value={signedInAs(person)}>
      <QueryClientProvider client={client}>
        <ApiScopeProvider>
          <ConnectAgentCard />
        </ApiScopeProvider>
      </QueryClientProvider>
    </AuthContext.Provider>,
  );
};

const heading = () => screen.findByRole("heading", { name: "Sign in" });

describe("before your agent signs in", () => {
  it("shows the sign-in prompt and copies exactly that text", async () => {
    const user = userEvent.setup();
    const write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue();
    show();
    await heading();
    const prompt = screen.getByLabelText("Prompt").textContent;
    expect(prompt).toBe(buildConnectPrompt("https://api.example.test"));
    expect(prompt).toContain("set up OneCLI for me");
    expect(screen.getByText("Use this prompt")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Copy prompt" }));
    expect(write).toHaveBeenCalledWith(prompt);
    // The mark under "Copy the prompt" copies the very same text.
    write.mockClear();
    await user.click(screen.getByRole("button", { name: "Copy the prompt" }));
    expect(write).toHaveBeenCalledWith(prompt);
    write.mockRestore();
  });

  it("says so when the browser will not copy", async () => {
    const user = userEvent.setup();
    const write = vi
      .spyOn(navigator.clipboard, "writeText")
      .mockRejectedValue(new Error("denied"));
    show();
    await heading();
    await user.click(screen.getByRole("button", { name: "Copy the prompt" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not copy. Select the prompt and copy it by hand.",
    );
    write.mockRestore();
  });

  it("lays out the line, three steps and the wait", async () => {
    show();
    expect((await heading()).tagName).toBe("H2");
    expect(
      screen.getByText(
        "Your agent acts as you in OneCLI: it adds items, sets permissions and connects agents to vaults.",
      ),
    ).toBeVisible();
    expect(
      within(screen.getByRole("list"))
        .getAllByRole("heading", { level: 3 })
        .map((h) => h.textContent),
    ).toEqual(["Copy the prompt", "Paste it", "Approve once in your browser"]);
    expect(screen.getByText("From then on it acts as you.")).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Waiting for you to sign in.",
    );
    expect(
      screen.queryByRole("button", { name: "Connect an agent" }),
    ).toBeNull();
  });

  it("a key made another way, or an expired login, is not a signed-in agent", async () => {
    keysApi.list.mockResolvedValue({
      data: [key("dashboard"), key("cli_login", "2000-01-01T00:00:00.000Z")],
      nextCursor: null,
    });
    show();
    expect(await heading()).toBeVisible();
  });
});

describe("once your agent is signed in", () => {
  it("is one slim line with Connect an agent, which opens the dialog", async () => {
    keysApi.list.mockResolvedValue({
      data: [key("cli_login")],
      nextCursor: null,
    });
    show();
    const row = await screen.findByRole("region", { name: "Your agent" });
    expect(row).toHaveTextContent(
      "Your agent adds items, sets permissions and connects agents to vaults.",
    );
    expect(screen.queryByRole("heading", { name: "Sign in" })).toBeNull();
    await userEvent.click(
      within(row).getByRole("button", { name: "Connect an agent" }),
    );
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "Say which vault and where it runs. Your agent does the rest.",
    );
  });

  it("says who is connected, and waits for the name rather than changing it", async () => {
    keysApi.list.mockResolvedValue({
      data: [key("cli_login")],
      nextCursor: null,
    });
    let answer: (me: unknown) => void = () => {};
    meApi.get.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    show();
    const row = await screen.findByRole("region", { name: "Your agent" });
    expect(row).not.toHaveTextContent(/connected/);
    answer({ user: { id: "u1", name: "Dana Cohen", email: "d@x.test" } });
    expect(await within(row).findByText("Dana is connected")).toBeVisible();
  });

  it("with no name to read, says you are connected", async () => {
    keysApi.list.mockResolvedValue({
      data: [key("cli_login")],
      nextCursor: null,
    });
    meApi.get.mockRejectedValue(new Error("offline"));
    show();
    const row = await screen.findByRole("region", { name: "Your agent" });
    expect(await within(row).findByText("You are connected")).toBeVisible();
  });
});

describe("while the check loads", () => {
  it("takes the shape this browser saw last, per person and organization", async () => {
    keysApi.list.mockReturnValue(new Promise(() => {}));
    show();
    // A placeholder: hidden from screen readers, in the card's shape.
    expect(
      await screen.findByRole("heading", {
        name: "Sign in",
        hidden: true,
      }),
    ).toBeInTheDocument();
    cleanup();
    localStorage.setItem(signedInMemoryKey("o1", "u1"), "1");
    show();
    expect(
      screen.queryByRole("heading", {
        name: "Sign in",
        hidden: true,
      }),
    ).toBeNull();
    expect(
      screen.getByText(
        "Your agent adds items, sets permissions and connects agents to vaults.",
      ),
    ).toBeInTheDocument();
  });

  it("never takes another person's shape on the same browser", async () => {
    keysApi.list.mockReturnValue(new Promise(() => {}));
    localStorage.setItem(signedInMemoryKey("o1", "u1"), "1");
    show("u2");
    expect(
      await screen.findByRole("heading", { name: "Sign in", hidden: true }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "Your agent adds items, sets permissions and connects agents to vaults.",
      ),
    ).toBeNull();
  });

  it("remembers the answer for the next visit", async () => {
    keysApi.list.mockResolvedValue({
      data: [key("cli_login")],
      nextCursor: null,
    });
    show();
    await screen.findByRole("region", { name: "Your agent" });
    await waitFor(() =>
      expect(localStorage.getItem(signedInMemoryKey("o1", "u1"))).toBe("1"),
    );
  });
});

describe("the sign-in check", () => {
  it("asks again every 2 s while the card waits, and the card turns into the line", async () => {
    show();
    await heading();
    keysApi.list.mockResolvedValue({
      data: [key("cli_login")],
      nextCursor: null,
    });
    expect(
      await screen.findByRole(
        "region",
        { name: "Your agent" },
        { timeout: 4000 },
      ),
    ).toBeVisible();
    const calls = keysApi.list.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 2_500));
    expect(keysApi.list).toHaveBeenCalledTimes(calls);
  }, 10_000);
});
