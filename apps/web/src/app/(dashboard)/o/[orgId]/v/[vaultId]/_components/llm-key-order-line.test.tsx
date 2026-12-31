// @vitest-environment jsdom
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { LlmKeyOrder } from "@/lib/api/v2-llm-key-order";

// The LLM keys tab's Claude key order: the line, and Edit order's save,
// reset, and a save refused because a key changed meanwhile.

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/o/o1/v/v1/services",
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const api = vi.hoisted(() => ({
  getLlmKeyOrder: vi.fn<(vaultId: string) => Promise<LlmKeyOrder[]>>(),
  putLlmKeyOrder:
    vi.fn<
      (vaultId: string, provider: string, ids: string[]) => Promise<LlmKeyOrder>
    >(),
  deleteLlmKeyOrder:
    vi.fn<(vaultId: string, provider: string) => Promise<void>>(),
}));
vi.mock("@/lib/api/v2-llm-key-order", () => api);

// Which keys rest: none, unless a test answers otherwise.
const restsApi = vi.hoisted(() => ({
  getLlmKeyRests: vi.fn(async (): Promise<unknown[]> => []),
  wakeLlmKey: vi.fn(),
}));
vi.mock("@/lib/api/v2-llm-key-rests", () => restsApi);

const { LlmKeyOrderLine } = await import("./llm-key-order-line");
const { V2ApiError } = await import("@/lib/api/v2-client");

const key = (
  id: string,
  plan: "subscription" | "api_key",
): LlmKeyOrder["services"][number] => ({
  id,
  name: id,
  plan,
  shared: false,
  enabled: true,
});

const order = (
  services: LlmKeyOrder["services"],
  custom = false,
): LlmKeyOrder[] => [{ provider: "anthropic", custom, services }];

const THREE = [
  key("Work plan", "subscription"),
  key("Home plan", "subscription"),
  key("Paid key", "api_key"),
];

const renderLine = () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <LlmKeyOrderLine vaultId="v1" />
    </QueryClientProvider>,
  );
};

const names = (list: HTMLElement) =>
  within(list)
    .getAllByRole("listitem")
    .map(
      (li) =>
        within(li).getByText(/plan|key/, { selector: ".font-medium" })
          .textContent,
    );

afterEach(() => vi.clearAllMocks());

describe("Claude key order", () => {
  it("shows nothing with one key", async () => {
    api.getLlmKeyOrder.mockResolvedValue(order([key("Only", "api_key")]));
    const { container } = renderLine();
    await waitFor(() => expect(api.getLlmKeyOrder).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("lists the keys in order, and saves a new one", async () => {
    api.getLlmKeyOrder.mockResolvedValue(order(THREE));
    api.putLlmKeyOrder.mockResolvedValue({
      provider: "anthropic",
      custom: true,
      services: THREE,
    });
    renderLine();
    expect(await screen.findByText("Claude key order")).toBeInTheDocument();
    expect(screen.getByText("(default)")).toBeInTheDocument();
    expect(screen.getByText(/1\./).closest("li")).toHaveTextContent(
      "1. Work plan (Subscription)",
    );

    await userEvent.click(screen.getByRole("button", { name: "Edit order" }));
    const dialog = await screen.findByRole("dialog", {
      name: "Claude key order",
    });
    // The paid key to the top, by its buttons. The focus stays on them.
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Move Paid key up" }),
    );
    expect(
      within(dialog).getByRole("button", { name: "Move Paid key up" }),
    ).toHaveFocus();
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Move Paid key up" }),
    );
    // At the top, up is off: the focus moves to down.
    expect(
      within(dialog).getByRole("button", { name: "Move Paid key down" }),
    ).toHaveFocus();
    const list = within(dialog).getByRole("list");
    expect(names(list)).toEqual(["Paid key", "Work plan", "Home plan"]);
    // Nothing saved yet, so there is no saved order to drop.
    expect(
      within(dialog).getByRole("button", { name: "Use the default order" }),
    ).toBeDisabled();

    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.putLlmKeyOrder).toHaveBeenCalledWith("v1", "anthropic", [
        "Paid key",
        "Work plan",
        "Home plan",
      ]),
    );
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
  });

  it("says until when a resting key rests", async () => {
    const until = new Date(Date.now() + 60 * 60 * 1000);
    api.getLlmKeyOrder.mockResolvedValue(order(THREE));
    restsApi.getLlmKeyRests.mockResolvedValueOnce([
      {
        serviceId: "Work plan",
        provider: "anthropic",
        until: until.toISOString(),
        reason: "plan_limit_reached",
      },
    ]);
    renderLine();
    const { restUntilLabel } =
      await import("@/lib/screens/services/llm-rest-words");
    const line = `1. Work plan (Subscription, resting until ${restUntilLabel(until.toISOString())})`;
    await waitFor(() =>
      expect(screen.getByText(/1\./).closest("li")).toHaveTextContent(line),
    );
    expect(screen.getByText(/2\./).closest("li")).toHaveTextContent(
      "2. Home plan (Subscription)",
    );
  });

  it("goes back to the default order", async () => {
    api.getLlmKeyOrder.mockResolvedValue(order(THREE, true));
    api.deleteLlmKeyOrder.mockResolvedValue();
    renderLine();
    await userEvent.click(
      await screen.findByRole("button", { name: "Edit order" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Use the default order" }),
    );
    await waitFor(() =>
      expect(api.deleteLlmKeyOrder).toHaveBeenCalledWith("v1", "anthropic"),
    );
  });

  it("a save refused because a key changed reads the order again and says so", async () => {
    api.getLlmKeyOrder.mockResolvedValueOnce(order(THREE));
    const added = [...THREE, key("New plan", "subscription")];
    api.getLlmKeyOrder.mockResolvedValue(order(added));
    api.putLlmKeyOrder.mockRejectedValue(
      new V2ApiError({
        status: 409,
        code: "conflict",
        message: "The vault's keys changed.",
        details: [],
        requestId: null,
      }),
    );
    renderLine();
    await userEvent.click(
      await screen.findByRole("button", { name: "Edit order" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      await within(dialog).findByText(/A key was added or removed/),
    ).toBeInTheDocument();
    expect(names(within(dialog).getByRole("list"))).toEqual([
      "Work plan",
      "Home plan",
      "Paid key",
      "New plan",
    ]);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("after a save refused because a key changed, the keys hold still until the order is read again", async () => {
    api.getLlmKeyOrder.mockResolvedValueOnce(order(THREE));
    const added = [...THREE, key("New plan", "subscription")];
    let answer: (value: LlmKeyOrder[]) => void = () => {};
    const held = new Promise<LlmKeyOrder[]>((resolve) => {
      answer = resolve;
    });
    api.getLlmKeyOrder.mockReturnValue(held);
    api.putLlmKeyOrder.mockRejectedValue(
      new V2ApiError({
        status: 409,
        code: "conflict",
        message: "The vault's keys changed.",
        details: [],
        requestId: null,
      }),
    );
    renderLine();
    await userEvent.click(
      await screen.findByRole("button", { name: "Edit order" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(api.getLlmKeyOrder.mock.calls.length).toBeGreaterThan(1),
    );
    expect(
      within(dialog).getByRole("button", { name: /Saving/ }),
    ).toBeDisabled();
    expect(
      within(dialog).getByRole("button", { name: "Move Paid key up" }),
    ).toBeDisabled();
    answer(order(added));
    expect(
      await within(dialog).findByText(/A key was added or removed/),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled();
    expect(names(within(dialog).getByRole("list"))).toEqual([
      "Work plan",
      "Home plan",
      "Paid key",
      "New plan",
    ]);
  });

  it("while a save is on its way, the keys hold still", async () => {
    api.getLlmKeyOrder.mockResolvedValue(order(THREE));
    api.putLlmKeyOrder.mockReturnValue(new Promise<LlmKeyOrder>(() => {}));
    renderLine();
    await userEvent.click(
      await screen.findByRole("button", { name: "Edit order" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.putLlmKeyOrder).toHaveBeenCalled());
    for (const name of ["Move Paid key up", "Move Work plan down"]) {
      expect(within(dialog).getByRole("button", { name })).toBeDisabled();
    }
    expect(
      within(dialog).getByRole("button", { name: "Move Paid key" }),
    ).toHaveAttribute("aria-disabled", "true");
  });

  it("a refused save whose order cannot be read again says so, and keeps the list", async () => {
    api.getLlmKeyOrder.mockResolvedValueOnce(order(THREE));
    api.getLlmKeyOrder.mockRejectedValue(new Error("offline"));
    api.putLlmKeyOrder.mockRejectedValue(
      new V2ApiError({
        status: 409,
        code: "conflict",
        message: "The vault's keys changed.",
        details: [],
        requestId: null,
      }),
    );
    renderLine();
    await userEvent.click(
      await screen.findByRole("button", { name: "Edit order" }),
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(
      within(dialog).getByRole("button", { name: "Move Paid key up" }),
    );
    await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(
      await within(dialog).findByText(/could not be read again/),
    ).toBeInTheDocument();
    expect(
      within(dialog).queryByText(/This is the vault's order now/),
    ).toBeNull();
    expect(names(within(dialog).getByRole("list"))).toEqual([
      "Work plan",
      "Paid key",
      "Home plan",
    ]);
  });
});
