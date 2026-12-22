// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { App } from "@/lib/api/v2-apps";
import { aService } from "@/lib/screens/services/service-fixtures";
import {
  PICKER_SEARCH_FROM,
  type PickableService,
} from "../session-service-words";
import { SHARED_OPTION_LINE } from "./service-option";
import { ServicesPicker } from "./services-picker";

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

const own = (n: number, over: Partial<PickableService> = {}) =>
  aService({ id: `svc${String(n)}`, name: `key-${String(n)}`, ...over });

const shared: PickableService = {
  ...own(90, { name: "Team Anthropic key", kind: "llm_key" }),
  shared: { usable: true },
};

const apps: App[] = [];

/**
 * The picker as the dialog holds it (`useSessionAccess`): every service at
 * first (null), then the vault's own that were picked. A pick is every
 * service again only when it holds every one, the shared ones too: the
 * vault's own alone name them.
 */
const Harness = ({
  services,
  sharedFailed = false,
  canPickAll = true,
  onChange,
}: {
  services: readonly PickableService[];
  sharedFailed?: boolean;
  canPickAll?: boolean;
  onChange?: (next: ReadonlySet<string>) => void;
}) => {
  const ownOnes = services.filter((s) => s.shared === undefined);
  const [picked, setPicked] = useState<ReadonlySet<string> | null>(null);
  const gets =
    picked === null ? services : ownOnes.filter((s) => picked.has(s.id));
  return (
    <>
      <label id="who" htmlFor="field">
        Each sandbox can use
      </label>
      <ServicesPicker
        id="field"
        labelledBy="who"
        services={services}
        apps={apps}
        gets={gets}
        selected={picked ?? new Set(ownOnes.map((s) => s.id))}
        onChange={(next) => {
          onChange?.(next);
          setPicked(services.every((s) => next.has(s.id)) ? null : next);
        }}
        sharedFailed={sharedFailed}
        canPickAll={canPickAll}
        problemId={gets.length === 0 ? "problem" : null}
      />
    </>
  );
};

const field = () =>
  screen.getByRole("button", { name: /^Each sandbox can use/ });

const openList = async () => {
  await userEvent.click(field());
  return within(screen.getByRole("dialog", { name: "Choose services" }));
};

describe("the field", () => {
  it("shows a chip for each service the session gets, and says them with its name", () => {
    render(<Harness services={[own(1), own(2)]} />);
    expect(field()).toHaveAccessibleName("Each sandbox can use key-1, key-2");
    expect(screen.getByRole("button", { name: "Remove key-1" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Remove key-2" })).toBeVisible();
  });

  it("takes a service out with its x, and keeps the keyboard on the field", async () => {
    const onChange = vi.fn<(next: ReadonlySet<string>) => void>();
    render(<Harness services={[own(1), own(2)]} onChange={onChange} />);
    await userEvent.click(screen.getByRole("button", { name: "Remove key-1" }));
    expect(onChange).toHaveBeenLastCalledWith(new Set(["svc2"]));
    expect(screen.queryByRole("button", { name: "Remove key-1" })).toBeNull();
    expect(field()).toHaveFocus();
    expect(field()).toHaveAccessibleName("Each sandbox can use key-2");
  });

  it("takes every one out with the x at its end, and asks for one", async () => {
    render(<Harness services={[own(1), own(2)]} />);
    await userEvent.click(screen.getByRole("button", { name: "Remove all" }));
    expect(screen.getByText("Pick services")).toBeVisible();
    expect(field()).toHaveAccessibleName("Each sandbox can use nothing");
    expect(field()).toHaveAttribute("aria-describedby", "problem");
    expect(screen.queryByRole("button", { name: "Remove all" })).toBeNull();
  });

  it("counts the chips past six", () => {
    render(<Harness services={[1, 2, 3, 4, 5, 6, 7, 8].map((n) => own(n))} />);
    expect(
      screen.getAllByRole("button", { name: /^Remove key-/ }),
    ).toHaveLength(6);
    expect(screen.getByText("+2")).toBeVisible();
  });
});

describe("the list", () => {
  it("opens on a click, checks what the session gets, and stays open while picking", async () => {
    render(<Harness services={[own(1), own(2)]} />);
    const list = await openList();
    const first = list.getByRole("option", { name: /key-1/ });
    expect(first).toHaveAttribute("aria-checked", "true");
    await userEvent.click(first);
    expect(first).toHaveAttribute("aria-checked", "false");
    expect(screen.queryByRole("button", { name: "Remove key-1" })).toBeNull();
    // Picked again, every one is back.
    await userEvent.click(first);
    expect(first).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByRole("dialog", { name: "Choose services" }),
    ).toBeVisible();
  });

  it("opens on a click on its words too", async () => {
    render(<Harness services={[own(1), own(2)]} />);
    await userEvent.click(screen.getByText("Each sandbox can use"));
    expect(
      screen.getByRole("dialog", { name: "Choose services" }),
    ).toBeVisible();
  });

  it("is worked from the keys: arrows, Space and Enter, then Escape back to the field", async () => {
    render(<Harness services={[own(1), own(2)]} />);
    field().focus();
    await userEvent.keyboard("{ArrowDown}");
    const list = within(
      screen.getByRole("dialog", { name: "Choose services" }),
    );
    expect(list.getByRole("listbox", { name: "Services" })).toHaveFocus();
    await userEvent.keyboard("{ArrowDown}");
    await userEvent.keyboard(" ");
    expect(list.getByRole("option", { name: /key-2/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
    await userEvent.keyboard("{Enter}");
    expect(list.getByRole("option", { name: /key-2/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await userEvent.keyboard("{Escape}");
    expect(
      screen.queryByRole("dialog", { name: "Choose services" }),
    ).toBeNull();
    expect(field()).toHaveFocus();
  });

  it("is searched once it is long, by a word a service holds", async () => {
    const many = Array.from({ length: PICKER_SEARCH_FROM }, (_, i) =>
      own(i + 1),
    );
    render(<Harness services={[...many, own(99, { name: "stripe-live" })]} />);
    const list = await openList();
    const search = list.getByRole("combobox", { name: "Search services" });
    expect(search).toHaveFocus();
    await userEvent.type(search, "STRIPE");
    expect(list.getAllByRole("option")).toHaveLength(1);
    await userEvent.clear(search);
    await userEvent.type(search, "nothing-like-it");
    expect(list.queryAllByRole("option")).toHaveLength(0);
    expect(
      list.getByText("No service has “nothing-like-it” in its name."),
    ).toBeVisible();
  });

  it("has no search while it is short", async () => {
    render(<Harness services={[own(1), own(2)]} />);
    const list = await openList();
    expect(list.queryByRole("combobox")).toBeNull();
  });
});

describe("a shared service", () => {
  it("comes only with every service: no x, and listed as such", async () => {
    render(<Harness services={[own(1), shared]} />);
    expect(field()).toHaveAccessibleName(
      "Each sandbox can use key-1, Team Anthropic key",
    );
    expect(
      screen.queryByRole("button", { name: "Remove Team Anthropic key" }),
    ).toBeNull();
    const list = await openList();
    const row = list.getByRole("option", { name: /Team Anthropic key/ });
    expect(row).toHaveTextContent(SHARED_OPTION_LINE);
    expect(row).toHaveAttribute("aria-checked", "true");
  });

  it("is not brought back by the vault's own picked again, and brings every one back itself", async () => {
    const onChange = vi.fn();
    render(<Harness services={[own(1), own(2), shared]} onChange={onChange} />);
    const list = await openList();
    const row = list.getByRole("option", { name: /Team Anthropic key/ });
    const first = list.getByRole("option", { name: /key-1/ });
    await userEvent.click(first);
    await userEvent.click(first);
    // Every one of the vault's own names them, never the shared one.
    expect(row).toHaveAttribute("aria-checked", "false");
    expect(first).toHaveAttribute("aria-checked", "true");
    await userEvent.click(row);
    expect(onChange).toHaveBeenLastCalledWith(
      new Set(["svc1", "svc2", "svc90"]),
    );
    expect(row).toHaveAttribute("aria-checked", "true");
    await userEvent.keyboard("{Escape}");
    expect(field()).toHaveAccessibleName(
      "Each sandbox can use key-1, key-2, Team Anthropic key",
    );
  });

  // A list cut short cannot give "every service": a shared one then
  // cannot be ticked, so no tick is shown that the session would not get.
  it("cannot be ticked when every service cannot be chosen", async () => {
    const onChange = vi.fn();
    render(
      <Harness
        services={[own(1), own(2), shared]}
        canPickAll={false}
        onChange={onChange}
      />,
    );
    const list = await openList();
    const row = list.getByRole("option", { name: /Team Anthropic key/ });
    await userEvent.click(list.getByRole("option", { name: /key-1/ }));
    onChange.mockClear();
    expect(row).toHaveAttribute("aria-disabled", "true");
    expect(row).toHaveTextContent(SHARED_OPTION_LINE);
    await userEvent.click(row);
    expect(onChange).not.toHaveBeenCalled();
    expect(row).toHaveAttribute("aria-checked", "false");
  });

  it("taken out, names the vault's own alone", async () => {
    render(<Harness services={[own(1), own(2), shared]} />);
    const list = await openList();
    const row = list.getByRole("option", { name: /Team Anthropic key/ });
    await userEvent.click(row);
    expect(row).toHaveAttribute("aria-checked", "false");
    await userEvent.keyboard("{Escape}");
    expect(field()).toHaveAccessibleName("Each sandbox can use key-1, key-2");
  });

  it("says so under the list when the shared ones could not be read", async () => {
    render(<Harness services={[own(1)]} sharedFailed />);
    const list = await openList();
    expect(
      list.getByText("Could not load the services shared with this vault."),
    ).toBeVisible();
  });
});
