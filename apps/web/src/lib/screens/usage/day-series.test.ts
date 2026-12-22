import { describe, expect, it } from "vitest";
import { dayLabel, daySeries } from "./day-series";

describe("dayLabel", () => {
  it("writes day then month, whatever the locale", () => {
    expect(dayLabel("2026-10-19")).toBe("19 Oct");
    expect(dayLabel("2026-11-02")).toBe("2 Nov");
    expect(dayLabel("2026-12-31")).toBe("31 Dec");
  });

  it("reads the day in UTC, and gives back what it cannot read", () => {
    expect(dayLabel("2026-01-01")).toBe("1 Jan");
    expect(dayLabel("not a day")).toBe("not a day");
  });
});

const day = (date: string, count: number) => ({ date, count });

describe("daySeries", () => {
  it("draws the total alone when the answer has no byResult", () => {
    const { stacked, points } = daySeries([day("2026-11-01", 5)]);
    expect(stacked).toBe(false);
    expect(points[0]).toMatchObject({ count: 5, allowed: 0, blocked: 0 });
  });

  it("stacks allowed, asked first and blocked, and puts unrecorded rows in other", () => {
    const { stacked, points } = daySeries([
      {
        ...day("2026-11-01", 7),
        byResult: { allowed: 3, approval: 2, blocked: 1 },
      },
    ]);
    expect(stacked).toBe(true);
    expect(points[0]).toEqual({
      date: "2026-11-01",
      count: 7,
      allowed: 3,
      asked: 2,
      blocked: 1,
      other: 1,
    });
  });

  it("stays total-only when some days lack byResult, and with no days", () => {
    expect(
      daySeries([
        {
          ...day("2026-11-01", 1),
          byResult: { allowed: 1, approval: 0, blocked: 0 },
        },
        day("2026-11-02", 2),
      ]).stacked,
    ).toBe(false);
    expect(daySeries([]).stacked).toBe(false);
  });
});
