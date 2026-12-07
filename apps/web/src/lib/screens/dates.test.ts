import { describe, expect, it } from "vitest";
import { dateLabel, exactTimeLabel } from "./dates";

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

describe("exactTimeLabel", () => {
  const at = "2026-11-03T09:05:07.000Z";

  it("writes the day first and a 24-hour time to the second, in UTC", () => {
    expect(exactTimeLabel(at, { timeZone: "UTC", locale: "en-US" })).toBe(
      "3 Nov 2026, 09:05:07 UTC",
    );
    expect(
      exactTimeLabel("2026-11-03T23:59:59.000Z", {
        timeZone: "UTC",
        locale: "en-US",
      }),
    ).toBe("3 Nov 2026, 23:59:59 UTC");
    expect(
      exactTimeLabel("2026-11-03T00:00:00.000Z", {
        timeZone: "UTC",
        locale: "en-US",
      }),
    ).toBe("3 Nov 2026, 00:00:00 UTC");
  });

  it("moves the day with the zone, and names the zone", () => {
    expect(
      exactTimeLabel("2026-11-03T23:30:00.000Z", {
        timeZone: "Asia/Tokyo",
        locale: "en-GB",
      }),
    ).toBe("4 Nov 2026, 08:30:00 GMT+9");
    expect(
      exactTimeLabel(at, { timeZone: "America/New_York", locale: "en-US" }),
    ).toBe("3 Nov 2026, 04:05:07 EST");
  });

  it("says nothing for a time it cannot read", () => {
    expect(exactTimeLabel("not a date")).toBe("");
  });
});
