// @vitest-environment jsdom
import { useState } from "react";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { InfoHint } from "./info-hint";

const Hint = () => {
  const [open, setOpen] = useState(false);
  return (
    <InfoHint label="About this page" open={open} onOpenChange={setOpen}>
      What this page is for.
    </InfoHint>
  );
};

const mark = () => screen.getByRole("button", { name: "About this page" });

/** A screen at least `sm` wide, or not: the one query the hint asks. */
const screenWide = (wide: boolean) => {
  window.matchMedia = (query: string): MediaQueryList => ({
    matches: wide,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  });
};

describe("an info hint", () => {
  const matchMedia = window.matchMedia;
  afterEach(() => {
    window.matchMedia = matchMedia;
  });

  it("is a real button, and opens on hover", async () => {
    render(<Hint />);
    expect(mark().tagName).toBe("BUTTON");
    await userEvent.hover(mark());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "What this page is for.",
    );
  });

  // A tooltip alone closes on a press and ignores a touch: a phone would
  // have a "?" that does nothing.
  it("opens on a tap, and a second tap closes it", async () => {
    render(<Hint />);
    const tap = () => {
      fireEvent.pointerDown(mark(), { pointerType: "touch" });
      fireEvent.click(mark());
    };
    tap();
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
    tap();
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    tap();
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
  });

  it("closes on a touch elsewhere, at once", async () => {
    render(
      <>
        <Hint />
        <button type="button">Elsewhere</button>
      </>,
    );
    fireEvent.pointerDown(mark(), { pointerType: "touch" });
    fireEvent.click(mark());
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
    // At the touch itself, not its click: a click that opens a sheet (the
    // sidebar on a phone) would leave the note open behind it. A touch
    // that starts a scroll has no click at all.
    const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
    fireEvent.pointerDown(elsewhere, { pointerType: "touch" });
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });

  // A mouse already opened it on hover: its click must not close it.
  it("opens on a click, and a second click keeps it", async () => {
    render(<Hint />);
    await userEvent.click(mark());
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
    await userEvent.click(mark());
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
  });

  it("opens on Enter from the keyboard", async () => {
    render(<Hint />);
    mark().focus();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    await userEvent.keyboard("{Enter}");
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
  });

  it("keeps the note on a press inside it", async () => {
    render(<Hint />);
    await userEvent.click(mark());
    await screen.findByRole("tooltip");
    const note = document.querySelector("[data-slot='tooltip-content']");
    if (!note) throw new Error("no note");
    fireEvent.pointerDown(note, { pointerType: "touch" });
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
  });

  it("closes on Escape", async () => {
    render(<Hint />);
    await userEvent.click(mark());
    expect(await screen.findByRole("tooltip")).toBeInTheDocument();
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
  });

  it("opens to the right of the ? on a wide screen", async () => {
    screenWide(true);
    render(<Hint />);
    await userEvent.click(mark());
    await screen.findByRole("tooltip");
    expect(
      document.querySelector("[data-slot='tooltip-content']"),
    ).toHaveAttribute("data-side", "right");
  });

  // On a phone the right of a title has no room for the note.
  it("opens under the ? on a phone", async () => {
    screenWide(false);
    render(<Hint />);
    await userEvent.click(mark());
    await screen.findByRole("tooltip");
    expect(
      document.querySelector("[data-slot='tooltip-content']"),
    ).toHaveAttribute("data-side", "bottom");
  });

  // A finger needs 44px, and the row under a title painted over the press
  // area's lower edge until the button was raised (found on iPhone and
  // Pixel). jsdom lays nothing out, so this pins the classes that do it:
  // the 20px square grows to a 44px button on a touch screen, with the
  // margin that keeps the square in place, one level over the row below.
  it("is a 44px press area over the row below on a touch screen", () => {
    render(<Hint />);
    expect(mark()).toHaveClass(
      "pointer-coarse:p-3",
      "pointer-coarse:-m-3",
      "pointer-coarse:relative",
      "pointer-coarse:z-1",
    );
    expect(mark().firstElementChild).toHaveClass("size-5");
  });
});
