// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpAuthorization, OrgMcpApp } from "@/lib/api/v2-mcp";
import { aService } from "@/lib/screens/services/service-fixtures";
import { aVault } from "@/lib/screens/vaults/vault-fixtures";

/**
 * The page that answers a chat app's request against the calls it really
 * makes: the client under it is the real one, and only the wire is a
 * stand-in. So a call that left out its organization is seen here, though
 * the page's address names none.
 */

interface Call {
  method: string;
  path: string;
  /** `X-Organization-Id` as the call itself named it. */
  organization: string | null;
  body: unknown;
}

const apiFetch = vi.hoisted(() =>
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
);
vi.mock("@/lib/api-fetch", () => ({ apiFetch }));

// Where the browser is sent after an answer: on record, never followed.
const leaveForApp = vi.hoisted(() => vi.fn<(address: string) => void>());
vi.mock("@/lib/mcp/leave-for-app", () => ({ leaveForApp }));

// The card's first second, with its buttons off, has its own test.
vi.mock("@/hooks/use-read-first", () => ({
  useReadFirst: () => true,
}));

const { AuthorizePage } = await import("./authorize-page");
const { default: Loading } = await import("../loading");
const {
  APP_NOT_CHECKED,
  NO_ORGANIZATION,
  REQUEST_OVER,
  UNKNOWN_APP_CAUTION,
  VAULT_NOT_YOURS,
} = await import("./authorize-words");
const { NOT_AVAILABLE } =
  await import("@/app/(connect)/approve/[vaultId]/[sessionId]/_components/approve-words");

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status });
const refused = (status: number, message = "no") =>
  json(
    {
      error: {
        code: status === 404 ? "not_found" : "forbidden",
        message,
        details: [],
        requestId: "req-1",
      },
    },
    status,
  );

const REQUEST: McpAuthorization = {
  id: "r1",
  app: { id: "chatgpt", name: "ChatGPT" },
  claimedName: null,
  returnHost: "chatgpt.com",
  vaultId: null,
  expiresAt: "2026-12-23T19:00:00.000Z",
};

const BACK = "https://chatgpt.com/connector/oauth/cb?code=c1&state=s1";

const allowed = (id: OrgMcpApp["id"], on: boolean): OrgMcpApp => ({
  id,
  name: id,
  allowed: on,
});

/** What the API holds. The person is in `o1` and `o2`: their vaults are
 *  in `o2`, which is the organization their sign-in names. */
const world = {
  request: (() => json(REQUEST)) as () => Response,
  organizations: ["o1", "o2"],
  vaults: [aVault({ id: "v1", name: "Research" })],
  services: [
    aService({ id: "svc1", name: "Stripe" }),
    aService({ id: "svc2", name: "Linear" }),
  ],
  mcpApps: [allowed("chatgpt", true), allowed("other", false)],
  decide: (() => json({ redirectTo: BACK })) as () => Response,
};

const calls: Call[] = [];

const page = <T,>(data: T[]) => json({ data, nextCursor: null });

const answerOf = (path: string, init?: RequestInit): Response => {
  const method = init?.method ?? "GET";
  const organization = new Headers(init?.headers).get("X-Organization-Id");
  const url = new URL(path, "http://api.test");
  calls.push({
    method,
    path,
    organization,
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  });
  if (url.pathname === "/v2/mcp-authorizations/r1")
    return method === "PATCH" ? world.decide() : world.request();
  if (url.pathname === "/v2/me")
    return json({
      user: { id: "u1", email: "u1@example.com", name: null },
      organizations: world.organizations.map((id) => ({ id, name: id })),
      activeOrganizationId: world.organizations.includes("o2") ? "o2" : null,
    });
  // Everything else is an organization's: only `o2` holds anything.
  if (organization !== "o2") return refused(404);
  if (url.pathname === "/v2/vaults") return page(world.vaults);
  if (url.pathname === "/v2/vaults/v1") {
    const vault = world.vaults.find((row) => row.id === "v1");
    return vault ? json(vault) : refused(404);
  }
  if (url.pathname === "/v2/vaults/v1/services") return page(world.services);
  if (url.pathname === "/v2/vaults/v1/shared-services") return page([]);
  if (url.pathname === "/v2/apps") return page([]);
  if (url.pathname === "/v2/org/mcp-apps") return page(world.mcpApps);
  return refused(404);
};

const show = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retryDelay: 0 } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return render(<AuthorizePage requestId="r1" />, { wrapper });
};

const decisions = () => calls.filter((call) => call.method === "PATCH");
const approveButton = () => screen.findByRole("button", { name: "Approve" });
/** Approve, once the vault's services are read and it can be pressed. */
const readyToApprove = async () => {
  const button = await approveButton();
  await waitFor(() => expect(button).toBeEnabled());
  return button;
};

beforeEach(() => {
  calls.length = 0;
  leaveForApp.mockReset();
  apiFetch
    .mockReset()
    .mockImplementation(async (path, init) => answerOf(path, init));
  world.request = () => json(REQUEST);
  world.organizations = ["o1", "o2"];
  world.vaults = [aVault({ id: "v1", name: "Research" })];
  world.services = [
    aService({ id: "svc1", name: "Stripe" }),
    aService({ id: "svc2", name: "Linear" }),
  ];
  world.mcpApps = [allowed("chatgpt", true), allowed("other", false)];
  world.decide = () => json({ redirectTo: BACK });
});

afterEach(cleanup);

describe("the page that answers a chat app's request", () => {
  it("draws its skeleton while the request is read, as its loading file does", () => {
    const { container } = render(<Loading />);
    expect(container.querySelector("main[aria-busy='true']")).not.toBeNull();
    cleanup();
    show();
    expect(document.querySelector("main[aria-busy='true']")).not.toBeNull();
  });

  it("says which app asks, where it sends the person back, and what to be sure of", async () => {
    show();
    expect(
      await screen.findByRole("heading", { name: "Connect ChatGPT to OneCLI" }),
    ).toBeVisible();
    const card = screen.getByRole("region", { name: "The request" });
    expect(within(card).getByText("ChatGPT")).toBeVisible();
    expect(within(card).getByText(/Sends you back to/)).toHaveTextContent(
      "Sends you back to chatgpt.com",
    );
    expect(
      within(card).getByText(
        "Only approve if you started this from ChatGPT yourself.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(UNKNOWN_APP_CAUTION)).toBeNull();
    // Nothing is decided by opening the page.
    expect(decisions()).toEqual([]);
  });

  it("draws Cursor's own mark for Grok Bot and Cursor, and the plain mark for an app with none", async () => {
    const marks = (card: HTMLElement) =>
      [...card.querySelectorAll("img")].map((img) =>
        decodeURIComponent(img.getAttribute("src") ?? ""),
      );
    world.request = () =>
      json({
        ...REQUEST,
        app: { id: "cursor", name: "Grok Bot and Cursor" },
        returnHost: "www.cursor.com",
      });
    world.mcpApps = [allowed("cursor", true), allowed("other", false)];
    show();
    await screen.findByRole("heading", {
      name: "Connect Grok Bot and Cursor to OneCLI",
    });
    const card = screen.getByRole("region", { name: "The request" });
    expect(marks(card).some((src) => src.includes("/icons/cursor.svg"))).toBe(
      true,
    );
    cleanup();
    world.request = () => json(REQUEST);
    world.mcpApps = [allowed("chatgpt", true), allowed("other", false)];
    show();
    await screen.findByRole("heading", { name: "Connect ChatGPT to OneCLI" });
    expect(
      marks(screen.getByRole("region", { name: "The request" })).some((src) =>
        src.includes("/icons/cursor.svg"),
      ),
    ).toBe(false);
  });

  it("shows an app OneCLI does not know by the address it proved, its name as its own claim", async () => {
    world.request = () =>
      json({
        ...REQUEST,
        app: { id: "other", name: "tools.example.com" },
        claimedName: "ChatGPT",
        returnHost: "tools.example.com",
      });
    show();
    // The name it gives itself is never the page's heading.
    expect(
      await screen.findByRole("heading", {
        name: "Connect a chat app to OneCLI",
      }),
    ).toBeVisible();
    expect(screen.getByText("Says it is")).toHaveTextContent(
      "Says it is ChatGPT",
    );
    expect(screen.getByText(UNKNOWN_APP_CAUTION)).toBeVisible();
    expect(
      screen.getByText(
        "Only approve if you started this from this app yourself.",
      ),
    ).toBeVisible();
    // Other apps are off here, and the words name that switch.
    expect(
      await screen.findByText(
        "Your organization only lets the chat apps OneCLI knows connect. An admin can allow other apps in Settings, under MCP.",
      ),
    ).toBeVisible();
    expect(await approveButton()).toBeDisabled();
  });

  it("approves the vault it starts on, every service ticked, for 30 days, in the vault's organization", async () => {
    show();
    fireEvent.click(await readyToApprove());
    await waitFor(() => expect(leaveForApp).toHaveBeenCalledWith(BACK));
    expect(decisions()).toEqual([
      {
        method: "PATCH",
        path: "/v2/mcp-authorizations/r1",
        organization: "o2",
        body: {
          decision: "approve",
          vaultId: "v1",
          services: ["svc1", "svc2"],
          expiresIn: 30 * 24 * 60 * 60,
        },
      },
    ]);
    // The browser is leaving: no second answer can be sent.
    expect(screen.getByRole("button", { name: "Deny" })).toBeDisabled();
    // Every read of the vault named its organization.
    for (const call of calls.filter((made) => made.path.includes("/vaults")))
      expect(call.organization, call.path).toBe("o2");
  });

  it("gives only the services left ticked, and none is not enough", async () => {
    show();
    const approve = await readyToApprove();
    fireEvent.click(screen.getByRole("checkbox", { name: /Linear/ }));
    fireEvent.click(approve);
    await waitFor(() => expect(leaveForApp).toHaveBeenCalled());
    expect(decisions()[0]?.body).toMatchObject({ services: ["svc1"] });
  });

  it("cannot approve with nothing ticked", async () => {
    show();
    const approve = await readyToApprove();
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(approve).toBeDisabled();
    expect(screen.getByText("Pick at least one service.")).toBeVisible();
  });

  it("denies with no organization named, and leaves for the app", async () => {
    show();
    fireEvent.click(await screen.findByRole("button", { name: "Deny" }));
    await waitFor(() => expect(leaveForApp).toHaveBeenCalledWith(BACK));
    expect(decisions()).toEqual([
      {
        method: "PATCH",
        path: "/v2/mcp-authorizations/r1",
        organization: null,
        body: { decision: "deny" },
      },
    ]);
  });

  it("names the one vault a request is for, with nothing to pick", async () => {
    world.request = () => json({ ...REQUEST, vaultId: "v1" });
    show();
    expect(await screen.findByText("Research")).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Vault" })).toBeNull();
    fireEvent.click(await readyToApprove());
    await waitFor(() => expect(leaveForApp).toHaveBeenCalled());
    expect(decisions()[0]).toMatchObject({
      organization: "o2",
      body: { decision: "approve", vaultId: "v1" },
    });
  });

  it("offers Deny alone for a vault the person cannot use", async () => {
    world.request = () => json({ ...REQUEST, vaultId: "v1" });
    world.vaults = [];
    show();
    expect(await screen.findByText(VAULT_NOT_YOURS)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("offers Deny alone to a person in no organization", async () => {
    world.organizations = [];
    show();
    expect(await screen.findByText(NO_ORGANIZATION)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
  });

  it("says the organization has the app turned off, and cannot approve", async () => {
    world.mcpApps = [allowed("chatgpt", false)];
    show();
    expect(
      await screen.findByText(
        "Your organization does not let ChatGPT connect. An admin can turn it on in Settings, under MCP.",
      ),
    ).toBeVisible();
    expect(await approveButton()).toBeDisabled();
    expect(screen.getByRole("button", { name: "Deny" })).toBeEnabled();
    // The switches read are the vault's organization's.
    expect(
      calls.find((call) => call.path === "/v2/org/mcp-apps")?.organization,
    ).toBe("o2");
  });

  it("shows a refusal in the API's words, and stays to be answered again", async () => {
    world.decide = () =>
      refused(403, "This plan's limit on agent sessions is reached.");
    show();
    fireEvent.click(await readyToApprove());
    expect(
      await screen.findByText(/This plan's limit on agent sessions is reached/),
    ).toBeVisible();
    expect(leaveForApp).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Approve" })).toBeEnabled(),
    );
  });

  it("ends as over when an answer is refused because the request is gone", async () => {
    show();
    const approve = await readyToApprove();
    world.decide = () => refused(404);
    world.request = () => refused(404);
    fireEvent.click(approve);
    expect(
      await screen.findByRole("heading", { name: REQUEST_OVER.title }),
    ).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("is a dead end for a request that is over", async () => {
    world.request = () => refused(404);
    show();
    expect(
      await screen.findByRole("heading", { name: REQUEST_OVER.title }),
    ).toBeVisible();
    expect(screen.getByText(REQUEST_OVER.words)).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows why an app could not be checked, in the API's words, with no button", async () => {
    world.request = () =>
      json(
        {
          error: {
            code: "validation_failed",
            message:
              "The app does not list the address it asked to go back to.",
            details: [
              {
                field: "redirect_uri",
                issue: "return_address_not_listed",
                message: "Not listed.",
              },
            ],
          },
        },
        422,
      );
    show();
    expect(
      await screen.findByRole("heading", { name: APP_NOT_CHECKED }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "The app does not list the address it asked to go back to.",
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("offers to try again when the request cannot be read", async () => {
    world.request = () => json({}, 500);
    show();
    expect(
      await screen.findByRole("heading", { name: NOT_AVAILABLE.title }),
    ).toBeVisible();
    world.request = () => json(REQUEST);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(
      await screen.findByRole("heading", { name: "Connect ChatGPT to OneCLI" }),
    ).toBeVisible();
  });
});
