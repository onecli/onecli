// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * The rule dialog's "an app" choice. The catalog here is three made-up apps,
 * out of order, so the cases hold what the control does with a catalog and
 * not which apps the product has today.
 */
vi.mock("@onecli/api/apps/registry", () => ({
  getApps: () => [
    { id: "slack", name: "Slack", icon: "/icons/slack.svg" },
    { id: "github", name: "GitHub", icon: "/icons/github.svg" },
    { id: "gmail", name: "Gmail", icon: "/icons/gmail.svg" },
  ],
}));

const { AppSelect } = await import("./app-select");

afterEach(cleanup);

const show = (value = "", invalid?: boolean) => {
  const onChange = vi.fn<(id: string) => void>();
  render(<AppSelect value={value} onChange={onChange} invalid={invalid} />);
  return { onChange, user: userEvent.setup() };
};

// The open list is modal, so the control behind it is hidden from the
// accessibility tree: found here either way.
const trigger = () => screen.getByRole("combobox", { hidden: true });
/** The open list's rows, by the words on them. */
const rows = () =>
  within(screen.getByRole("dialog"))
    .getAllByRole("button")
    .map((row) => row.textContent);

describe("the rule dialog's app choice", () => {
  it("asks for an app when none is picked, and lists the catalog by name", async () => {
    const { user } = show();
    expect(trigger()).toHaveTextContent("Select an app…");
    expect(trigger()).toHaveAttribute("aria-expanded", "false");
    await user.click(trigger());
    expect(trigger()).toHaveAttribute("aria-expanded", "true");
    expect(rows()).toEqual(["GitHub", "Gmail", "Slack"]);
  });

  it("shows the picked app's name on the control", () => {
    show("gmail");
    expect(trigger()).toHaveTextContent("Gmail");
    expect(trigger()).not.toHaveTextContent("Select an app…");
  });

  it("picking a row hands back that app's id and closes the list", async () => {
    const { onChange, user } = show();
    await user.click(trigger());
    await user.click(
      within(screen.getByRole("dialog")).getByText("Slack", {
        selector: "button span",
      }),
    );
    expect(onChange.mock.calls).toEqual([["slack"]]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("the search narrows the list whatever the case, and says when nothing matches", async () => {
    const { user } = show();
    await user.click(trigger());
    const search = screen.getByRole("textbox", { name: "Search apps" });
    await user.type(search, "  gM ");
    expect(rows()).toEqual(["Gmail"]);
    await user.clear(search);
    await user.type(search, "zzz");
    expect(
      within(screen.getByRole("dialog")).queryAllByRole("button"),
    ).toHaveLength(0);
    expect(screen.getByText("No apps found.")).toBeInTheDocument();
  });

  it("a list closed with a search in it opens again with every app", async () => {
    const { user } = show();
    await user.click(trigger());
    await user.type(screen.getByRole("textbox", { name: "Search apps" }), "g");
    expect(rows()).toEqual(["GitHub", "Gmail"]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await user.click(trigger());
    expect(screen.getByRole("textbox", { name: "Search apps" })).toHaveValue(
      "",
    );
    expect(rows()).toEqual(["GitHub", "Gmail", "Slack"]);
  });

  it("is marked invalid only when it is told so", () => {
    show("", true);
    expect(trigger()).toHaveAttribute("aria-invalid", "true");
    cleanup();
    show("");
    expect(trigger()).not.toHaveAttribute("aria-invalid");
  });
});
