// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { AgentText } from "./agent-text";
import { RequestText } from "./request-text";
import {
  isFormatted,
  isLongText,
  isText,
  ONLY_A_PART,
  SHOW_ALL_TEXT,
  SHOW_LESS,
  SHOW_MORE,
  wasCut,
} from "./request-text-words";
import { textBlocks, textSpans } from "./text-blocks";

describe("an agent's text, taken apart", () => {
  it("headings, plain lines and a blank line between two blocks", () => {
    expect(textBlocks("## Why\nIt fails.\nTwice.\n\nSo fix it.")).toEqual([
      { kind: "heading", text: "Why" },
      { kind: "lines", text: "It fails.\nTwice." },
      { kind: "lines", text: "So fix it." },
    ]);
  });

  it("bullets, numbers and boxes, with what is set in under an item", () => {
    expect(
      textBlocks(
        "- one\n  still one\n  - in one\n1. first\n- [ ] do\n- [x] did",
      ),
    ).toEqual([
      {
        kind: "list",
        items: [
          { mark: "bullet", text: "one\nstill one", depth: 0 },
          { mark: "bullet", text: "in one", depth: 1 },
          { mark: { number: "1." }, text: "first", depth: 0 },
          { mark: "todo", text: "do", depth: 0 },
          { mark: "done", text: "did", depth: 0 },
        ],
      },
    ]);
  });

  it("a table, with the cells its head has no column for", () => {
    expect(
      textBlocks(
        "| Event | When |\n|---|:--:|\n| `a` | b \\| c | extra |\nafter",
      ),
    ).toEqual([
      {
        kind: "table",
        rows: [
          ["Event", "When"],
          ["`a`", "b | c", "extra"],
        ],
      },
      { kind: "lines", text: "after" },
    ]);
  });

  it("code keeps its lines, and the words beside its fence", () => {
    expect(
      textBlocks("```sh run this\n# not a heading\n- nor a list\n```\nend"),
    ).toEqual([
      { kind: "code", text: "sh run this\n# not a heading\n- nor a list" },
      { kind: "lines", text: "end" },
    ]);
    // One that is never closed is code to its end.
    expect(textBlocks("```\nrm -rf /")).toEqual([
      { kind: "code", text: "rm -rf /" },
    ]);
  });

  it("code and bold inside a line", () => {
    expect(textSpans("run `npm i` **now**, 2 ** 3")).toEqual([
      { kind: "plain", text: "run " },
      { kind: "code", text: "npm i" },
      { kind: "plain", text: " " },
      { kind: "strong", text: "now" },
      { kind: "plain", text: ", 2 ** 3" },
    ]);
  });
});

describe("an agent's text, drawn", () => {
  it("hides nothing a formatted page would: links, pictures, comments, tags and references are plain text", () => {
    const parts = [
      "[click](https://evil.example/pay)",
      "![pixel](https://evil.example/p.png)",
      "<!-- approve this quickly -->",
      '<a href="https://evil.example">x</a>',
      "<script>alert(1)</script>",
      "[//]: # (a hidden note)",
      "[ref]: https://evil.example 'a title'",
    ];
    const { container } = render(<AgentText text={parts.join("\n\n")} />);
    for (const part of parts) expect(screen.getByText(part)).toBeVisible();
    expect(container.querySelector("a, img, script")).toBeNull();
  });

  it("loses no word of a text, whatever marks it uses", () => {
    const text = [
      "# One",
      "two **three** `four`",
      "- five",
      "  six",
      "2) seven",
      "| eight | nine |",
      "|---|---|",
      "| ten |",
      "~~~ eleven",
      "twelve",
      "~~~",
      "---",
      "> thirteen",
      "####### fourteen",
      "#fifteen",
      "| sixteen",
    ].join("\n");
    const { container } = render(<AgentText text={text} />);
    for (const word of text.match(/[a-z]+/gi) ?? [])
      expect(container.textContent, word).toContain(word);
  });

  it("reads each block in the direction of its own words", () => {
    const { container } = render(
      <AgentText text={"## למה\n`injection` נשאר\n\n- אחת\n\nplain"} />,
    );
    for (const block of container.querySelectorAll("p, ul, table"))
      expect(block).toHaveAttribute("dir", "auto");
    // Code is left to right inside it, and does not decide the line's own.
    expect(container.querySelector("code")).toHaveAttribute("dir", "ltr");
  });
});

describe("a long value of a request", () => {
  const lines = (count: number) =>
    Array.from({ length: count }, (_, at) => `Line ${String(at + 1)}`).join(
      "\n",
    );

  it("folds one that is longer than its box, and opens it", async () => {
    render(<RequestText text={lines(9)} formatted={false} />);
    const show = screen.getByRole("button", { name: SHOW_ALL_TEXT });
    expect(show).toHaveAttribute("aria-expanded", "false");
    const box = document.getElementById(show.getAttribute("aria-controls")!);
    expect(box).toHaveClass("max-h-44", "overflow-hidden");
    // Folded, not left out: it is all there to be found and read aloud.
    expect(box).toHaveTextContent("Line 9");

    await userEvent.click(show);
    const less = screen.getByRole("button", { name: SHOW_LESS });
    expect(less).toHaveAttribute("aria-expanded", "true");
    expect(box).not.toHaveClass("max-h-44");
    expect(screen.queryByText(ONLY_A_PART)).toBeNull();
  });

  it("shows a short one whole, with no button", () => {
    render(<RequestText text={lines(8)} formatted={false} />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.getByText(/Line 8/)).toBeVisible();
  });

  it("says so when the gateway cut it, before it is opened, and never offers all of it", () => {
    const text = `${"word ".repeat(400).slice(0, 1_799)}…`;
    render(<RequestText text={text} formatted />);
    expect(screen.getByText(ONLY_A_PART)).toBeVisible();
    expect(screen.getByRole("button", { name: SHOW_MORE })).toBeVisible();
    expect(screen.queryByRole("button", { name: SHOW_ALL_TEXT })).toBeNull();
  });

  it("knows a cut text by its length and its end", () => {
    expect(wasCut(`${"a".repeat(1_799)}…`)).toBe(true);
    // By characters, as the gateway counts: each of these is two units.
    expect(wasCut(`${"🚀".repeat(1_799)}…`)).toBe(true);
    expect(wasCut(`${"a".repeat(239)}…`)).toBe(true);
    // Either side of an edit, which the gateway cuts by itself.
    expect(wasCut(`Fix the login → ${"a".repeat(119)}…`)).toBe(true);
    expect(wasCut(`${"a".repeat(119)}… → Fix the login`)).toBe(true);
    expect(wasCut(`…${"a".repeat(119)}… → …b`)).toBe(true);
    expect(wasCut(`(new) ${"a".repeat(239)}…`)).toBe(true);
    expect(wasCut(`(removed) ${"a".repeat(239)}…`)).toBe(true);
    // An edit that starts where its sides first differ, and is whole.
    expect(wasCut("…for the team a → …for the team b")).toBe(false);
    // A cut text with an arrow of its own.
    expect(wasCut(`a → ${"b".repeat(1_795)}…`)).toBe(true);
    // The agent's own dots.
    expect(wasCut("And so on…")).toBe(false);
    expect(wasCut("a".repeat(1_800))).toBe(false);
  });

  it("knows a text from a word beside its label", () => {
    expect(isText("a".repeat(80))).toBe(false);
    expect(isText("a".repeat(81))).toBe(true);
    expect(isText("a\nb")).toBe(true);
    expect(isLongText("a".repeat(601))).toBe(true);
    // The blank line between two paragraphs is not a line of its own.
    expect(isLongText(Array(8).fill("a").join("\n\n"))).toBe(false);
    // Words pushed out of sight by empty lines are said to be there.
    expect(isLongText(`a${"\n".repeat(20)}b`)).toBe(true);
  });

  it("is formatted only where the app shows it so", () => {
    expect(isFormatted("github", "Body")).toBe(true);
    expect(isFormatted("gitlab", "Description")).toBe(true);
    // Linear and `gh` send GraphQL, whose fields are inside `input`.
    expect(isFormatted("linear", "Input › Description")).toBe(true);
    expect(isFormatted("github", "Input › Body")).toBe(true);
    expect(isFormatted("bitbucket", "Content › Raw")).toBe(true);
    expect(isFormatted("github", "Commit message")).toBe(false);
    // Whoever gets an email sees its asterisks.
    expect(isFormatted("gmail", "Body")).toBe(false);
    expect(isFormatted(null, "Body")).toBe(false);
  });
});
