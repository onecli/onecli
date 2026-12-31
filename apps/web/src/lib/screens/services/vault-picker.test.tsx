// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { V2Page } from "@/lib/api/v2-client";
import type { Vault } from "@/lib/api/v2-vaults";
import { aVault } from "@/lib/screens/vaults/vault-fixtures";
import { VaultPicker, type PickedVault } from "./vault-picker";

const vaultsApi = vi.hoisted(() => ({
  pick: vi.fn<(q: string) => Promise<V2Page<Vault>>>(),
}));
vi.mock("@/lib/api/v2-vaults", () => vaultsApi);

/**
 * The closed picker shows the picked vault as the vault list does: by its
 * image, or by its initials when it has none. The list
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
  it("draws the vault's initials in its tile", () => {
    draw({ id: "v2", name: "Data Ops", color: "plum" });
    const picker = screen.getByRole("combobox", { name: "Vault" });
    const tile = picker.querySelector("span[aria-hidden='true']");
    expect(tile?.textContent).toBe("D");
  });
});

describe("the choice of every vault", () => {
  const vault = (id: string, name: string): Vault =>
    aVault({ id, name, slug: name.toLowerCase() });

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
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ id: "v2", name: "Data" }),
    );
    expect(onPick).not.toHaveBeenCalled();
  });

  it("searches on the server, after a rest, with what was typed", async () => {
    vaultsApi.pick.mockResolvedValue({
      data: [vault("v2", "Staging")],
      nextCursor: null,
    });
    drawFilter();
    await userEvent.click(screen.getByRole("combobox", { name: "Vault" }));
    await screen.findByRole("option", { name: "Staging" });
    vaultsApi.pick.mockClear();
    vaultsApi.pick.mockResolvedValue({
      data: [vault("v9", "Production")],
      nextCursor: null,
    });
    // `delay: null`: the keys go in without yielding to the event loop. The
    // default yields a task between keys, and on a loaded machine that gap
    // can outlast the picker's rest, which then searches for "pro". The
    // rest is still what keeps "p" to "pro" from being sent.
    await userEvent.type(
      screen.getByRole("combobox", { name: "Find a vault" }),
      "prod",
      { delay: null },
    );
    expect(
      await screen.findByRole("option", { name: "Production" }),
    ).toBeInTheDocument();
    // One call for the rested text, not one per letter.
    expect(vaultsApi.pick.mock.calls.map(([q]) => q)).toEqual(["prod"]);
    // The browser filters nothing: the API's answer is the list.
    expect(screen.queryByRole("option", { name: "Staging" })).toBeNull();
  });

  it("shows a slug under an option only where another option shares its name", async () => {
    vaultsApi.pick.mockResolvedValue({
      data: [
        { ...vault("v8", "Demos"), slug: "demos" },
        { ...vault("v9", "Demos"), slug: "demos-2" },
        vault("v2", "Staging"),
      ],
      nextCursor: null,
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <span id="vault-label">Vault</span>
        <VaultPicker
          labelledBy="vault-label"
          value={null}
          onChange={() => undefined}
        />
      </QueryClientProvider>,
    );
    await userEvent.click(screen.getByRole("combobox", { name: "Vault" }));
    await screen.findByRole("option", { name: /Staging/ });
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual(["Demosdemos", "Demosdemos-2", "Staging"]);
  });
});
