// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppPermissionDefinitionSummary } from "@onecli/api/apps/app-permissions/types";

/**
 * The rule dialog's "narrow by tools" choice. What it hands back is what the
 * rule stores, so each case holds the exact ids, in the catalog's order.
 */
const catalog = vi.hoisted(() => ({
  data: undefined as AppPermissionDefinitionSummary[] | undefined,
  isPending: false,
}));
vi.mock("@/hooks/use-app-permissions", () => ({
  useAppPermissionDefinitions: () => catalog,
}));

const { AppToolsPicker } = await import("./app-tools-picker");

const tool = (id: string, name: string, description = "") => ({
  id,
  name,
  description,
});

/** Reads with no umbrella, and writes with one that covers the group. */
const TRACKER: AppPermissionDefinitionSummary = {
  provider: "tracker",
  groups: [
    {
      category: "read",
      tools: [
        tool("list_issues", "List issues", "Every issue of a project"),
        tool("get_issue", "Get an issue"),
        tool("search", "Search", "Find issues by words"),
      ],
    },
    {
      category: "write",
      tools: [tool("create_issue", "Create an issue"), tool("close", "Close")],
      wildcard: tool("write_all", "All write operations", "Every write"),
      wildcardComplete: true,
    },
  ],
};

/** Reads whose umbrella misses a tool, so it is never offered. */
const WIKI: AppPermissionDefinitionSummary = {
  provider: "wiki",
  groups: [
    {
      category: "read",
      tools: [tool("get_page", "Get a page"), tool("find", "Find pages")],
      wildcard: tool("read_all", "All read operations"),
      wildcardComplete: false,
    },
  ],
};

afterEach(() => {
  cleanup();
  catalog.data = undefined;
  catalog.isPending = false;
});

const show = (provider: string, value: string[] = []) => {
  catalog.data ??= [TRACKER, WIKI];
  const onChange = vi.fn<(next: string[]) => void>();
  render(
    <AppToolsPicker provider={provider} value={value} onChange={onChange} />,
  );
  return { onChange, user: userEvent.setup() };
};

const trigger = () => screen.getByRole("combobox");
const box = (name: string | RegExp) => screen.getByRole("checkbox", { name });

describe("what the control says before it is opened", () => {
  it("says All tools for an empty choice", () => {
    show("tracker");
    expect(trigger()).toHaveTextContent("All tools");
    expect(trigger()).toBeEnabled();
  });

  it("counts the picked tools of the app's tools, umbrellas not counted", () => {
    show("tracker", ["list_issues", "search"]);
    expect(trigger()).toHaveTextContent("2 of 5 tools");
  });

  it("names a picked umbrella, and counts what is picked beside it", () => {
    show("tracker", ["list_issues", "write_all"]);
    expect(trigger()).toHaveTextContent("All write operations · 1 more");
  });

  it("does not count a tool its own picked umbrella already holds", () => {
    show("tracker", ["write_all", "close"]);
    expect(trigger()).toHaveTextContent("All write operations");
    expect(trigger()).not.toHaveTextContent("more");
  });

  it("cannot be opened for an app with no tools in the catalog", () => {
    show("no-such-app");
    expect(trigger()).toBeDisabled();
    expect(trigger()).toHaveTextContent("No tools to narrow");
  });

  it("while the catalog loads, stays usable and counts with no total", async () => {
    catalog.isPending = true;
    catalog.data = [];
    const { user } = show("tracker", ["list_issues", "search"]);
    expect(trigger()).toBeEnabled();
    expect(trigger()).toHaveTextContent("2 tools");
    await user.click(trigger());
    expect(screen.getByText("Loading tools…")).toBeInTheDocument();
  });
});

describe("a group with no umbrella", () => {
  it("a tool is added in the catalog's order, not the order it was pressed in", async () => {
    const { onChange, user } = show("tracker", ["search"]);
    await user.click(trigger());
    await user.click(box(/^List issues/));
    expect(onChange.mock.calls).toEqual([[["list_issues", "search"]]]);
  });

  it("a picked tool is taken out when pressed again", async () => {
    const { onChange, user } = show("tracker", ["list_issues", "search"]);
    await user.click(trigger());
    expect(box(/^List issues/)).toBeChecked();
    await user.click(box(/^List issues/));
    expect(onChange.mock.calls).toEqual([[["search"]]]);
  });

  it("its heading picks every tool of the group, and keeps the other group's", async () => {
    const { onChange, user } = show("tracker", ["close"]);
    await user.click(trigger());
    const all = box("Select all Read-only tools");
    expect(all).not.toBeChecked();
    await user.click(all);
    expect(onChange.mock.calls).toEqual([
      [["list_issues", "get_issue", "search", "close"]],
    ]);
  });

  it("its heading, checked when all are picked, clears the group", async () => {
    const { onChange, user } = show("tracker", [
      "list_issues",
      "get_issue",
      "search",
      "close",
    ]);
    await user.click(trigger());
    const all = box("Select all Read-only tools");
    expect(all).toBeChecked();
    await user.click(all);
    expect(onChange.mock.calls).toEqual([[["close"]]]);
  });

  it("shows how many of the group are picked while only some are", async () => {
    const { user } = show("tracker", ["list_issues"]);
    await user.click(trigger());
    expect(screen.getByText("1/3")).toBeInTheDocument();
  });
});

describe("a group with an umbrella that covers it", () => {
  it("its heading is the umbrella: checking it stores the one id and drops the group's own tools", async () => {
    const { onChange, user } = show("tracker", ["search", "close"]);
    await user.click(trigger());
    const umbrella = box("All write operations");
    expect(umbrella).not.toBeChecked();
    await user.click(umbrella);
    expect(onChange.mock.calls).toEqual([[["search", "write_all"]]]);
  });

  it("when on, every tool under it is checked, locked and marked included", async () => {
    const { onChange, user } = show("tracker", ["write_all"]);
    await user.click(trigger());
    expect(box("All write operations")).toBeChecked();
    for (const name of [/^Create an issue/, /^Close/]) {
      expect(box(name)).toBeChecked();
      expect(box(name)).toBeDisabled();
    }
    expect(screen.getAllByText("· included")).toHaveLength(2);
    // It covers its tools, so there is nothing to uncheck it for.
    expect(
      screen.queryByText("Uncheck to choose tools individually"),
    ).not.toBeInTheDocument();
    // The other group's tools are not covered by it.
    expect(box(/^Search/)).toBeEnabled();
    expect(box(/^Search/)).not.toBeChecked();
    await user.click(box(/^Close/));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("unchecking it takes out only the umbrella", async () => {
    const { onChange, user } = show("tracker", ["search", "write_all"]);
    await user.click(trigger());
    await user.click(box("All write operations"));
    expect(onChange.mock.calls).toEqual([[["search"]]]);
  });
});

describe("a group whose umbrella misses a tool", () => {
  it("is never offered the umbrella: its heading picks the tools one by one", async () => {
    const { onChange, user } = show("wiki");
    await user.click(trigger());
    expect(
      screen.queryByRole("checkbox", { name: "All read operations" }),
    ).not.toBeInTheDocument();
    await user.click(box("Select all Read-only tools"));
    expect(onChange.mock.calls).toEqual([[["get_page", "find"]]]);
  });

  it("an umbrella stored before stays in sight, says how to leave it, and locks no tool", async () => {
    const { onChange, user } = show("wiki", ["read_all"]);
    expect(trigger()).toHaveTextContent("All read operations");
    await user.click(trigger());
    expect(box("All read operations")).toBeChecked();
    expect(
      screen.getByText("Uncheck to choose tools individually"),
    ).toBeInTheDocument();
    expect(box(/^Get a page/)).toBeEnabled();
    expect(box(/^Get a page/)).not.toBeChecked();
    expect(screen.queryByText("· included")).not.toBeInTheDocument();
    await user.click(box("All read operations"));
    expect(onChange.mock.calls).toEqual([[[]]]);
  });
});

describe("the search", () => {
  it("narrows the rows by name or description, and a heading still acts on its whole group", async () => {
    const { onChange, user } = show("tracker");
    await user.click(trigger());
    await user.type(
      screen.getByRole("textbox", { name: "Search tools" }),
      "  WORDS ",
    );
    // Only "Search" has the word, in its description.
    expect(screen.getAllByRole("checkbox")).toHaveLength(2);
    expect(box(/^Search/)).toBeInTheDocument();
    await user.click(box("Select all Read-only tools"));
    expect(onChange.mock.calls).toEqual([
      [["list_issues", "get_issue", "search"]],
    ]);
  });

  it("a search that names the umbrella shows its whole group", async () => {
    const { user } = show("tracker");
    await user.click(trigger());
    await user.type(
      screen.getByRole("textbox", { name: "Search tools" }),
      "all write",
    );
    expect(box("All write operations")).toBeInTheDocument();
    expect(box(/^Create an issue/)).toBeInTheDocument();
    expect(box(/^Close/)).toBeInTheDocument();
    expect(
      screen.queryByRole("checkbox", { name: /^Search/ }),
    ).not.toBeInTheDocument();
  });

  it("says which words matched nothing", async () => {
    const { user } = show("tracker");
    await user.click(trigger());
    await user.type(
      screen.getByRole("textbox", { name: "Search tools" }),
      " zzz ",
    );
    expect(screen.getByText("No tools match “zzz”.")).toBeInTheDocument();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });
});
