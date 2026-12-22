// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { App } from "@/lib/api/v2-apps";
import type { RequestedService } from "@/lib/api/v2-requested-services";
import type { Service } from "@/lib/api/v2-services";
import type { Vault } from "@/lib/api/v2-vaults";

// A vault's Services and what the person's agent asked for when they
// approved it: the card, what each of its rows opens, and Not now.

const router = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => router,
  usePathname: () => "/o/o1/v/v1/services",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
  rename: vi.fn<(id: string, name: string) => Promise<Vault>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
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
vi.mock("@/lib/api/v2-apps", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-apps")>()),
  list: appsApi.list,
}));

const requestedApi = vi.hoisted(() => ({
  list: vi.fn<(vaultId: string) => Promise<RequestedService[]>>(),
  clear: vi.fn<(vaultId: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-requested-services", () => requestedApi);

vi.mock("@/lib/api/v2-org-apps", () => ({
  list: vi.fn(async () => ({ data: [], nextCursor: null })),
}));
vi.mock("@/lib/api/v2-usage", () => ({
  vaultNames: vi.fn(async () => []),
  sessionNames: vi.fn(async () => []),
}));
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: () => null,
}));

const { VaultServicesScreen } = await import("./vault-services-screen");
const { V2ApiError } = await import("@/lib/api/v2-client");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");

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

const asked = (
  name: string,
  kind: RequestedService["kind"],
): RequestedService => ({
  name,
  kind,
  requestedAt: "2026-12-15T10:00:00.000Z",
});

const refusal = (status: number) =>
  new V2ApiError({
    status,
    code: "not_found",
    message: "This OneCLI takes no agent sign-ups.",
    details: [],
    requestId: "req-7",
  });

/** An answer the test gives when it chooses to. */
const later = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const show = () => {
  vaultsApi.get.mockResolvedValue(aVault());
  servicesApi.list.mockResolvedValue({ data: [], nextCursor: null });
  appsApi.list.mockResolvedValue({ data: [GITHUB], nextCursor: null });
  return render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, retryDelay: 0 } },
        })
      }
    >
      <VaultServicesScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
};

const card = async () =>
  within(await screen.findByRole("region", { name: "Your agent asked for" }));

/** The page itself, past its skeleton: Add service is there to press. */
const pageDrawn = async () => {
  const [add] = await screen.findAllByRole("button", { name: "Add service" });
  expect(add).toBeEnabled();
};

afterEach(() => {
  for (const fn of Object.values(vaultsApi)) fn.mockReset();
  servicesApi.list.mockReset();
  appsApi.list.mockReset();
  requestedApi.list.mockReset();
  requestedApi.clear.mockReset();
});

describe("a vault's Services: what the agent asked for", () => {
  it("lists each asked service, an app by the catalogue's name and a host as that host", async () => {
    requestedApi.list.mockResolvedValue([
      asked("github", "app"),
      asked("api.stripe.com", "host"),
    ]);
    show();
    const box = await card();
    expect(requestedApi.list).toHaveBeenCalledWith("v1");
    expect(await box.findByText("GitHub")).toBeInTheDocument();
    expect(box.getByText("api.stripe.com").parentElement).toHaveTextContent(
      "A key that will be sent to api.stripe.com",
    );
    expect(box.getAllByRole("listitem")).toHaveLength(2);
    // Nothing the agent wrote is a link.
    expect(box.queryByRole("link")).toBeNull();
  });

  it("an asked app opens Add service on that app", async () => {
    requestedApi.list.mockResolvedValue([asked("github", "app")]);
    show();
    const box = await card();
    await userEvent.click(
      await box.findByRole("button", { name: "Add GitHub" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add to a vault" }),
    );
    expect(
      await dialog.findByRole("button", { name: "GitHub", pressed: true }),
    ).toBeInTheDocument();
    // Opened in place: the address did not move.
    expect(router.push).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
  });

  it("an asked host opens the API key form with the host filled in", async () => {
    requestedApi.list.mockResolvedValue([asked("api.stripe.com", "host")]);
    show();
    const box = await card();
    await userEvent.click(
      box.getByRole("button", { name: "Add api.stripe.com" }),
    );
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add to a vault" }),
    );
    expect(dialog.getByRole("tab", { name: "API key" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(dialog.getByLabelText("API host")).toHaveValue("api.stripe.com");
  });

  // What the agent wrote is read as a short link's `?add=` is: an app id
  // or a host, or nothing.
  it.each([
    "https://evil.example/login",
    "//evil.example",
    "javascript:alert(1)",
    "GitHub (official)",
    "../settings",
  ])(
    "a name that is no app id and no host (%s) is text with no button",
    async (name) => {
      requestedApi.list.mockResolvedValue([asked(name, "host")]);
      show();
      const box = await card();
      expect(box.getByText(name)).toBeInTheDocument();
      expect(box.queryByRole("button", { name: /^Add/ })).toBeNull();
      expect(box.queryByRole("link")).toBeNull();
    },
  );

  it("gives the keyboard back to the row's button when Add service closes", async () => {
    requestedApi.list.mockResolvedValue([asked("api.stripe.com", "host")]);
    show();
    const box = await card();
    const add = box.getByRole("button", { name: "Add api.stripe.com" });
    await userEvent.click(add);
    const dialog = within(
      await screen.findByRole("dialog", { name: "Add to a vault" }),
    );
    await userEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(add).toHaveFocus();
  });

  it("Not now clears the list, shows it is working, and the card goes", async () => {
    requestedApi.list.mockResolvedValue([asked("github", "app")]);
    const clearing = later<void>();
    requestedApi.clear.mockReturnValue(clearing.promise);
    show();
    const box = await card();
    await userEvent.click(box.getByRole("button", { name: "Not now" }));
    const working = await box.findByRole("button", { name: "Clearing…" });
    expect(working).toBeDisabled();
    expect(requestedApi.clear.mock.calls).toEqual([["v1"]]);
    clearing.resolve();
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Your agent asked for" }),
      ).toBeNull(),
    );
    // The rest of the page stays as it was.
    await pageDrawn();
  });

  it("says why when Not now is refused, and keeps the list", async () => {
    requestedApi.list.mockResolvedValue([asked("github", "app")]);
    requestedApi.clear.mockRejectedValue(
      new V2ApiError({
        status: 403,
        code: "forbidden",
        message: "You cannot use this vault.",
        details: [],
        requestId: "req-8",
      }),
    );
    show();
    const box = await card();
    await userEvent.click(box.getByRole("button", { name: "Not now" }));
    expect(await box.findByRole("alert")).toHaveTextContent(
      "You cannot use this vault.",
    );
    expect(box.getAllByRole("listitem")).toHaveLength(1);
  });
});

describe("a vault's Services: nothing asked for", () => {
  it("draws no card for an empty list", async () => {
    requestedApi.list.mockResolvedValue([]);
    show();
    await pageDrawn();
    expect(screen.queryByText("Your agent asked for")).toBeNull();
    expect(appsApi.list).not.toHaveBeenCalled();
  });

  // A server that takes no agent sign-ups, an older API, or one that is
  // down: the page is the page it always was.
  it.each([404, 403, 500])(
    "draws the page with no card when the read answers %i",
    async (status) => {
      requestedApi.list.mockRejectedValue(refusal(status));
      show();
      await pageDrawn();
      expect(screen.queryByText("Your agent asked for")).toBeNull();
      expect(requestedApi.list).toHaveBeenCalledTimes(1);
    },
  );

  // The card is in place when the page lands: the list never jumps.
  it("keeps the page's skeleton until the read has answered", async () => {
    const reading = later<RequestedService[]>();
    requestedApi.list.mockReturnValue(reading.promise);
    show();
    await waitFor(() => expect(vaultsApi.get).toHaveBeenCalled());
    await waitFor(() => expect(requestedApi.list).toHaveBeenCalled());
    expect(screen.getByText("Loading services")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add service" })).toBeNull();
    reading.resolve([asked("github", "app")]);
    await card();
    await pageDrawn();
  });
});
