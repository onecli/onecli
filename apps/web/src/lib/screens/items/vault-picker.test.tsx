// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";
import { VaultPicker, type PickedVault } from "./vault-picker";

const vaultsApi = vi.hoisted(() => ({
  pick: vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

/**
 * The closed picker shows the picked vault as the vault list does: the
 * person's own vault by its lock, a shared one by its initials. The list
 * is read only when the picker opens, so nothing is fetched here.
 */

const draw = (value: PickedVault) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <span id="vault-label">Vault</span>
      <VaultPicker
        labelledBy="vault-label"
        value={value}
        onChange={() => undefined}
      />
    </QueryClientProvider>,
  );

afterEach(() => {
  cleanup();
  vaultsApi.pick.mockReset();
});

describe("the picked vault", () => {
  it("is the lock for the person's own vault", () => {
    draw({ id: "v1", name: "Personal", personal: true });
    const picker = screen.getByRole("combobox", { name: "Vault" });
    expect(picker).toHaveTextContent("Personal");
    const tile = picker.querySelector("span[aria-hidden='true']");
    expect(tile?.querySelector("svg.lucide-lock")).not.toBeNull();
    expect(tile?.textContent).toBe("");
  });

  it("is its initials for a shared vault", () => {
    draw({ id: "v2", name: "Data Ops", personal: false });
    const picker = screen.getByRole("combobox", { name: "Vault" });
    const tile = picker.querySelector("span[aria-hidden='true']");
    expect(tile?.querySelector("svg.lucide-lock")).toBeNull();
    expect(tile?.textContent).toBe("Do");
  });
});

describe("the choice of every vault", () => {
  const vault = (id: string, name: string): Vault => ({
    id,
    name,
    slug: name.toLowerCase(),
    personal: false,
    agentCount: 0,
    itemCount: 0,
    createdAt: "2026-11-01T10:00:00.000Z",
    members: [],
    memberCount: 0,
    logoUrl: null,
    lastUsedAt: null,
  });

  beforeAll(() => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.scrollIntoView ??= () => {};
  });

  const drawFilter = () => {
    const onChange = vi.fn<(vault: PickedVault) => void>();
    const onPick = vi.fn<() => void>();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <span id="vault-label">Vault</span>
        <VaultPicker
          labelledBy="vault-label"
          value={null}
          onChange={onChange}
          anyChoice={{ label: "All vaults", onPick }}
        />
      </QueryClientProvider>,
    );
    return { onChange, onPick };
  };

  it("names the field while no vault is picked, and comes first in the list", async () => {
    vaultsApi.pick.mockResolvedValue({
      data: [vault("v1", "Engineering"), vault("v2", "Data")],
      nextCursor: null,
    });
    const { onChange, onPick } = drawFilter();
    const picker = screen.getByRole("combobox", { name: "Vault" });
    expect(picker).toHaveTextContent("All vaults");
    await userEvent.click(picker);
    await waitFor(() =>
      expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
        "All vaults",
        "Engineering",
        "Data",
      ]),
    );
    // Enter on opening keeps every vault: it is the first, active choice.
    await userEvent.keyboard("{Enter}");
    expect(onPick).toHaveBeenCalledOnce();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("leaves while a search is typed, so Enter picks a vault found", async () => {
    vaultsApi.pick.mockImplementation(async (q) => ({
      data: q === "" ? [vault("v1", "Engineering")] : [vault("v2", "Data")],
      nextCursor: null,
    }));
    const { onChange, onPick } = drawFilter();
    await userEvent.click(screen.getByRole("combobox", { name: "Vault" }));
    await screen.findByRole("option", { name: "Engineering" });
    await userEvent.type(
      screen.getByRole("combobox", { name: "Find a vault" }),
      "da",
    );
    await screen.findByRole("option", { name: "Data" });
    expect(screen.queryByRole("option", { name: "All vaults" })).toBeNull();
    await userEvent.keyboard("{Enter}");
    expect(onChange).toHaveBeenCalledWith({
      id: "v2",
      name: "Data",
      personal: false,
    });
    expect(onPick).not.toHaveBeenCalled();
  });
});
