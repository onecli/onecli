// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { Service, ServiceListFilter } from "@/lib/api/v2-services";
import type { Vault } from "@/lib/api/v2-vaults";

// A vault's Services narrowed to one secret manager's keys (`?source=`),
// as the Secret managers page links to it, and the vault's menu, which no
// longer opens a sources panel.

const address = vi.hoisted(() => ({ search: "" }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/o/o1/v/v1/services",
  useSearchParams: () => new URLSearchParams(address.search),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

const vaultsApi = vi.hoisted(() => ({
  get: vi.fn<(id: string) => Promise<Vault>>(),
  pick: vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
  rename: vi.fn<(id: string, name: string) => Promise<Vault>>(),
  remove: vi.fn<(id: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

const servicesApi = vi.hoisted(() => ({
  list: vi.fn<
    (
      vaultId: string,
      options?: ServiceListFilter & { cursor?: string | null },
    ) => Promise<V2Page<Service>>
  >(),
}));
vi.mock("@/lib/api/v2-services", async (original) => ({
  ...(await original<typeof import("@/lib/api/v2-services")>()),
  ...servicesApi,
}));

vi.mock("@/lib/api/v2-org-apps", () => ({
  list: vi.fn(async () => ({ data: [], nextCursor: null })),
}));
vi.mock("@/lib/api/v2-requested-services", () => ({
  list: vi.fn(async () => []),
}));
vi.mock("@/lib/api/v2-usage", () => ({
  vaultNames: vi.fn(async () => []),
}));
vi.mock("@private/vault-shared-services", () => ({
  VaultSharedServices: () => null,
}));

const { VaultServicesScreen } = await import("./vault-services-screen");
const { aVault } = await import("@/lib/screens/vaults/vault-fixtures");
const { aService } = await import("@/lib/screens/services/service-fixtures");

const FROM_ONEPASSWORD = aService({
  id: "k1",
  name: "OpenAI",
  kind: "api_key",
  source: {
    provider: "onepassword",
    ref: "op://Engineering/OpenAI/credential",
    label: ["Engineering", "OpenAI", "credential"],
  },
});

const show = (
  search: string,
  rows: Service[],
  nextCursor: string | null = null,
) => {
  address.search = search;
  vaultsApi.get.mockResolvedValue(aVault());
  vaultsApi.pick.mockResolvedValue({ data: [aVault()], nextCursor: null });
  servicesApi.list.mockResolvedValue({ data: rows, nextCursor });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <VaultServicesScreen orgId="o1" vaultId="v1" />
    </QueryClientProvider>,
  );
};

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

afterEach(() => {
  for (const fn of Object.values(vaultsApi)) fn.mockReset();
  servicesApi.list.mockReset();
});

describe("a vault's Services, narrowed to a secret manager", () => {
  it("asks for that secret manager's keys and says so in a chip", async () => {
    show("source=onepassword", [FROM_ONEPASSWORD]);
    expect(await screen.findByText("OpenAI")).toBeInTheDocument();
    expect(servicesApi.list).toHaveBeenCalledWith("v1", {
      kind: null,
      source: "onepassword",
      cursor: null,
    });
    expect(screen.getByText("From 1Password")).toBeInTheDocument();
    expect(
      screen.getByRole("link", {
        name: "Show all, not only from 1Password",
      }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services");
  });

  it("keeps the filter as the kind changes, and clears it on its own", async () => {
    show("source=bitwarden&kind=api_key", []);
    const kinds = within(
      await screen.findByRole("navigation", { name: "Kinds of service" }),
    );
    expect(kinds.getByRole("link", { name: "LLM keys" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?kind=llm_key&source=bitwarden",
    );
    expect(kinds.getByRole("link", { name: "All" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?source=bitwarden",
    );
    expect(
      screen.getByRole("link", {
        name: "Show all, not only from Bitwarden",
      }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services?kind=api_key");
  });

  it("says when no key reads from it, with the way back", async () => {
    show("source=onepassword", []);
    expect(
      await screen.findByText("No services from 1Password"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Show all services" }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services");
    expect(screen.queryByText("No services yet")).toBeNull();
  });

  it("links the next page of that secret manager's keys, not of every service", async () => {
    show("source=onepassword", [FROM_ONEPASSWORD], "c2");
    const pager = within(
      await screen.findByRole("navigation", { name: "Pages of services" }),
    );
    expect(
      pager.getByRole("link", { name: "Go to next page" }),
    ).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?source=onepassword&cursor=c2",
    );
  });

  it("asks for a later page with the filter, and leads back to its first page", async () => {
    show("source=onepassword&cursor=c2", [FROM_ONEPASSWORD]);
    expect(await screen.findByText("OpenAI")).toBeInTheDocument();
    expect(servicesApi.list).toHaveBeenCalledWith("v1", {
      kind: null,
      source: "onepassword",
      cursor: "c2",
    });
    const pager = within(
      screen.getByRole("navigation", { name: "Pages of services" }),
    );
    expect(pager.getByRole("link", { name: "First page" })).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?source=onepassword",
    );
    // Clearing the filter or changing the kind starts from the first page.
    expect(
      screen.getByRole("link", {
        name: "Show all, not only from 1Password",
      }),
    ).toHaveAttribute("href", "/o/o1/v/v1/services");
    expect(
      within(
        screen.getByRole("navigation", { name: "Kinds of service" }),
      ).getByRole("link", { name: "API keys" }),
    ).toHaveAttribute(
      "href",
      "/o/o1/v/v1/services?kind=api_key&source=onepassword",
    );
  });

  it("ignores a secret manager this build does not know", async () => {
    show("source=lastpass", []);
    expect(await screen.findByText("No services yet")).toBeInTheDocument();
    expect(servicesApi.list).toHaveBeenCalledWith("v1", {
      kind: null,
      source: null,
      cursor: null,
    });
    expect(screen.queryByText(/^From /)).toBeNull();
  });
});

describe("the vault's menu on Services", () => {
  it("offers Recently deleted, and no sources panel", async () => {
    show("", []);
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", {
        name: "More actions for Engineering",
      }),
    );
    await screen.findByRole("menuitem", { name: "Recently deleted" });
    expect(
      screen.getAllByRole("menuitem").map((entry) => entry.textContent),
    ).toEqual(["Recently deleted"]);
  });
});
