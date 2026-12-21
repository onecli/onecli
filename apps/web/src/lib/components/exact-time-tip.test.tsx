// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { exactTimeLabel } from "@/lib/screens/dates";
import { ExactTimeTip } from "./exact-time-tip";

const AT = "2026-12-03T14:05:09.000Z";

describe("a time in words", () => {
  it("says its exact moment on keyboard focus, not on hover alone", async () => {
    render(<ExactTimeTip iso={AT}>in 4 days</ExactTimeTip>);
    const words = screen.getByText("in 4 days");
    expect(words.tagName).toBe("TIME");
    expect(words).toHaveAttribute("datetime", AT);
    await userEvent.tab();
    expect(words).toHaveFocus();
    expect(
      (
        await screen.findAllByText(exactTimeLabel(AT, { timeZone: "UTC" }), {
          exact: false,
        })
      ).length,
    ).toBeGreaterThan(0);
  });
});
