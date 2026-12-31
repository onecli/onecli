// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "@/lib/api/v2-apps";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service } from "@/lib/api/v2-services";
import type { Vault } from "@/lib/api/v2-vaults";

// The notice that an app of the vault must be signed in to again: what it
// says, what its button does, and that a close is remembered until an app
// is refused again.

const at = vi.hoisted(() => ({ path: "/o/o1/v/v1" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => at.path,
  useSearchParams: () => new URLSearchParams(),
}));

const popup = vi.hoisted(() => ({
  open: vi.fn<(app: string, scope: object) => Window | null>(),
}));
vi.mock("@/lib/connect-popup", () => ({ openConnectPopup: popup.open }));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const servicesApi = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<V2Page<Service>>>(),
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  ...servicesApi,
}));

const appsApi = vi.hoisted(() => ({
  list: vi.fn<() => Promise<V2Page<App>>>(),
}));
vi.mock("@/lib/api/v2-apps", () => appsApi);

const { ReconnectNotice, reconnectNoticeClosedKey, reconnectNoticeWords } =
  await import("./reconnect-notice");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { aService } = await import("./service-fixtures");

const GMAIL = aService({
  id: "s1",
  kind: "app",
  app: "gmail",
  name: "alex@example.com",
  state: "reauth_required",
});
const SLACK = aService({
  id: "s2",
  kind: "app",
  app: "slack",
  name: "Acme Slack",
  state: "reauth_required",
});
const FINE = aService({ id: "s3", name: "OpenAI", kind: "api_key" });

const SINCE = "2026-12-18T11:00:00.000Z";
const LATER = "2026-12-19T09:00:00.000Z";

/** The vault's answer and its apps', then the notice over a page. */
const answers = (services: Service[], since: string | null = SINCE) => {
  vaultsApi.get.mockResolvedValue(
    aVault({ needsAttention: since !== null, needsAttentionSince: since }),
  );
  servicesApi.list.mockResolvedValue({ data: services, nextCursor: null });
  appsApi.list.mockResolvedValue({ data: [], nextCursor: null });
};

const draw = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryDelay: 0 } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ReconnectNotice orgId="o1" vaultId="v1" />
      <p>page</p>
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  at.path = "/o/o1/v/v1";
  vi.clearAllMocks();
});

describe("what the notice says", () => {
  it("names one app", () => {
    expect(reconnectNoticeWords(["Gmail (alex@example.com)"])).toBe(
      "Gmail (alex@example.com) needs you to sign in again. Agents can't use it until you do.",
    );
  });

  it("counts and names several", () => {
    expect(reconnectNoticeWords(["A", "B", "C"])).toBe(
      "3 apps need you to sign in again: A, B and C. Agents can't use them until you do.",
    );
  });

  it("names none when it knows none", () => {
    expect(reconnectNoticeWords([])).toBe(
      "An app in this vault needs you to sign in again. Agents can't use it until you do.",
    );
  });
});

describe("the notice over a vault's pages", () => {
  it("reads no services and says nothing for a vault with nothing to fix", async () => {
    answers([GMAIL], null);
    draw();
    await screen.findByText("page");
    await vi.waitFor(() => expect(vaultsApi.get).toHaveBeenCalled());
    expect(screen.queryByRole("status")).toBeNull();
    expect(servicesApi.list).not.toHaveBeenCalled();
  });

  it("holds its place while the names load, then says them", async () => {
    answers([GMAIL]);
    let answer: (page: V2Page<Service>) => void = () => {};
    servicesApi.list.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    draw();
    const box = await screen.findByRole("status");
    expect(box).toHaveAttribute("aria-busy", "true");
    expect(box).toHaveTextContent("");
    answer({ data: [GMAIL], nextCursor: null });
    await vi.waitFor(() =>
      expect(screen.getByRole("status")).toHaveTextContent(
        "alex@example.com needs you to sign in again",
      ),
    );
    expect(screen.getByRole("status")).toHaveAttribute("aria-busy", "false");
  });

  it("opens the app's sign-in on the first press when one app needs it", async () => {
    answers([GMAIL, FINE]);
    popup.open.mockReturnValue({ closed: false } as Window);
    draw();
    await userEvent.click(
      await screen.findByRole("button", { name: "Reconnect alex@example.com" }),
    );
    expect(popup.open.mock.calls).toEqual([
      ["gmail", { connectionId: "s1", vaultId: "v1" }],
    ]);
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(
      /Finish in the window that opened/,
    );
  });

  it("sends the person to Services when several need it, and not from Services itself", async () => {
    answers([GMAIL, SLACK]);
    const over = draw();
    const link = await screen.findByRole("link", { name: "Go to Services" });
    expect(link).toHaveAttribute("href", "/o/o1/v/v1/services");
    expect(screen.getByRole("status")).toHaveTextContent(
      "2 apps need you to sign in again: alex@example.com and Acme Slack.",
    );
    over.unmount();

    at.path = "/o/o1/v/v1/services";
    draw();
    expect(
      await screen.findByText(/2 apps need you to sign in again/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("finds an app past the first page of a large vault", async () => {
    answers([]);
    servicesApi.list
      .mockResolvedValueOnce({ data: [FINE], nextCursor: "more" })
      .mockResolvedValueOnce({ data: [GMAIL], nextCursor: null });
    draw();
    expect(
      await screen.findByRole("button", { name: "Reconnect alex@example.com" }),
    ).toBeInTheDocument();
  });

  it("still says so, naming none, when the apps cannot be read", async () => {
    answers([]);
    servicesApi.list.mockRejectedValue(new Error("down"));
    draw();
    expect(
      await screen.findByText(/An app in this vault needs you to sign in/),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Go to Services" }),
    ).toBeInTheDocument();
  });

  it("goes when every app is signed in, though the vault has not been read again", async () => {
    answers([{ ...GMAIL, state: "ready" }]);
    draw();
    await screen.findByRole("status");
    await vi.waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("stays closed once closed, and comes back for a later refusal", async () => {
    answers([GMAIL]);
    const first = draw();
    await userEvent.click(
      await screen.findByRole("button", { name: "Close this notice" }),
    );
    expect(screen.queryByRole("status")).toBeNull();
    expect(window.localStorage.getItem(reconnectNoticeClosedKey("v1"))).toBe(
      SINCE,
    );
    first.unmount();

    // The next visit: the same refusal. Nothing is said, or read for it.
    servicesApi.list.mockClear();
    const second = draw();
    await vi.waitFor(() => expect(vaultsApi.get).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("status")).toBeNull();
    expect(servicesApi.list).not.toHaveBeenCalled();
    second.unmount();

    // The same app, reconnected and refused again while this browser was
    // away: a later refusal, said again.
    answers([GMAIL], LATER);
    draw();
    expect(
      await screen.findByText(/alex@example.com needs you to sign in again/),
    ).toBeInTheDocument();
  });
});
