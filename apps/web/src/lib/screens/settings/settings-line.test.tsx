// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { SettingsLine } from "./settings-line";

afterEach(cleanup);

describe("SettingsLine", () => {
  // Beside the action on a phone, the line wrapped to five short rows.
  it("puts the action under the line on a phone, on the right, beside it from a tablet up", () => {
    render(
      <SettingsLine action={<button type="button">Add key</button>}>
        Keys that call the API as you.
      </SettingsLine>,
    );
    const row = screen.getByText(
      "Keys that call the API as you.",
    ).parentElement;
    expect(row).toHaveClass("flex-col", "sm:flex-row", "sm:justify-between");
    const action = screen.getByRole("button", { name: "Add key" });
    expect(row).toContainElement(action);
    // Right aligned on its own row, as every page's controls are on a phone.
    expect(action.parentElement).toHaveClass("self-end", "sm:self-auto");
  });
});
