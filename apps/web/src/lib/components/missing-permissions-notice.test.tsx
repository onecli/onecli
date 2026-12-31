// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { MissingPermissionsNotice } from "./missing-permissions-notice";

const PERMISSIONS = [
  { scope: "mail.read", name: "Read mail", description: "Read messages" },
  { scope: "mail.send", name: "Send mail", description: "Send messages" },
];
const ALLOWED = [
  { scope: "mail.labels", name: "Manage labels", description: "Edit labels" },
];

/** Each part of the note: its label, then its names. */
const parts = (notice: HTMLElement) =>
  Array.from(notice.children, (part) => [
    part.querySelector("p")?.textContent,
    ...within(part as HTMLElement)
      .getAllByRole("listitem")
      .map((line) => line.textContent),
  ]);

describe("MissingPermissionsNotice", () => {
  it("says what was allowed, then what is missing, one to a line", () => {
    render(
      <MissingPermissionsNotice permissions={PERMISSIONS} allowed={ALLOWED} />,
    );
    const notice = screen.getByRole("status");
    expect(parts(notice)).toEqual([
      ["Allowed:", "Manage labels"],
      ["Missing:", "Read mail", "Send mail"],
    ]);
    // A green tick beside each one allowed, a red cross beside each one
    // missing. The labels say it too, so the marks are not read aloud.
    const marks = Array.from(notice.querySelectorAll("li"), (line) => {
      const mark = line.querySelector("svg");
      return [
        line.textContent,
        mark?.getAttribute("class")?.match(/lucide-(check|x)\b/)?.[1],
        mark?.getAttribute("class")?.match(/text-(brand|destructive)/)?.[1],
        mark?.getAttribute("aria-hidden"),
      ];
    });
    expect(marks).toEqual([
      ["Manage labels", "check", "brand", "true"],
      ["Read mail", "x", "destructive", "true"],
      ["Send mail", "x", "destructive", "true"],
    ]);
    // A note, not a warning: no alert, no amber, square corners.
    expect(screen.queryByRole("alert")).toBeNull();
    expect(notice.className).not.toMatch(/amber|rounded/);
    // What each permission does is not listed, and the note has no button
    // of its own: the screen's are under it.
    expect(notice).not.toHaveTextContent("Read messages");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says only what is missing when nothing else was asked for", () => {
    render(<MissingPermissionsNotice permissions={PERMISSIONS} />);
    expect(parts(screen.getByRole("status"))).toEqual([
      ["Missing:", "Read mail", "Send mail"],
    ]);
    expect(screen.queryByText("Allowed:")).toBeNull();
  });
});
