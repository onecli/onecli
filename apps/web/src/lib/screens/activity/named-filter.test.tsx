// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { NamedFilter } from "./named-filter";

// Radix Select asks for these, and jsdom has neither.
beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

/** Made-up session ids of the shape the API makes. */
const LAPTOP_1 = "3f2a9c1b-7d4e-4a6b-9c8d-1e2f3a4b5c6d";
const LAPTOP_2 = "91c0de44-2b3a-4c5d-8e9f-0a1b2c3d4e5f";
const DOCS = "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9";
const PAST = "c7d8e9f0-1a2b-4c3d-9e4f-5a6b7c8d9e0f";

const SESSIONS = [
  { id: LAPTOP_1, name: "claude · laptop" },
  { id: DOCS, name: "docs-bot" },
  { id: LAPTOP_2, name: "claude · laptop" },
];

const show = (value: string | null = null) => {
  const onChange = vi.fn<(next: string | null) => void>();
  render(
    <NamedFilter
      label="Agent session"
      allLabel="All sessions"
      items={SESSIONS}
      value={value}
      onChange={onChange}
    />,
  );
  return onChange;
};

const open = async () =>
  userEvent.click(screen.getByRole("combobox", { name: "Agent session" }));

describe("a filter over named things", () => {
  it("tells two sessions of one name apart by the start of their ids, and leaves a lone name alone", async () => {
    show();
    await open();
    expect(
      screen.getAllByRole("option").map((option) => option.textContent),
    ).toEqual([
      "All sessions",
      "claude · laptop 3f2a9c1b…",
      "docs-bot",
      "claude · laptop 91c0de44…",
    ]);
  });

  it("gives the picked id, and null for all", async () => {
    const onChange = show(DOCS);
    expect(
      screen.getByRole("combobox", { name: "Agent session" }),
    ).toHaveTextContent("docs-bot");
    await open();
    await userEvent.click(
      screen.getByRole("option", { name: "claude · laptop 91c0de44…" }),
    );
    expect(onChange).toHaveBeenLastCalledWith(LAPTOP_2);
    await open();
    await userEvent.click(screen.getByRole("option", { name: "All sessions" }));
    expect(onChange).toHaveBeenLastCalledWith(null);
  });

  it("shows a picked id that is not in the list by its short form", () => {
    show(PAST);
    expect(
      screen.getByRole("combobox", { name: "Agent session" }),
    ).toHaveTextContent("c7d8e9f0…");
  });

  it("keeps the start of the id whole when a repeated name is picked, and lets the name give way", () => {
    show(LAPTOP_2);
    const trigger = screen.getByRole("combobox", { name: "Agent session" });
    expect(trigger).toHaveTextContent("claude · laptop 91c0de44…");
    expect(screen.getByText("claude · laptop")).toHaveClass("truncate");
    expect(screen.getByText("91c0de44…")).toHaveClass("shrink-0");
  });
});
