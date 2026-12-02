import { describe, expect, it } from "vitest";
import { dateLabel } from "./dates";

describe("dateLabel", () => {
  const at = "2026-11-03T12:00:00.000Z";

  it("writes day month year in en-US", () => {
    expect(dateLabel(at, "en-US")).toBe("3 Nov 2026");
  });

  it("writes day month year in en-GB", () => {
    expect(dateLabel(at, "en-GB")).toBe("3 Nov 2026");
  });

  it("says nothing for a time it cannot read", () => {
    expect(dateLabel("not a date", "en-US")).toBe("");
  });
});
