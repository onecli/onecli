import { describe, expect, it } from "vitest";
import {
  ABOUT_TO_RUN_OUT,
  readsAsTime,
  secondsLeft,
  timeLeftWords,
} from "./time-left-words";

describe("how long a request has left", () => {
  const NOW = Date.parse("2026-12-17T10:00:00.000Z");
  const at = (ms: number) => new Date(NOW + ms).toISOString();

  it.each([
    [180_000, 180, "3 min left"],
    [161_000, 161, "2 min left"],
    // A part of a second still counts as that second.
    [59_001, 60, "1 min left"],
    [60_000, 60, "1 min left"],
    // Under a minute it counts the seconds.
    [59_000, 59, "59 s left"],
    [41_000, 41, "41 s left"],
    [1_000, 1, "1 s left"],
    [1, 1, "1 s left"],
  ])("%i ms left is %i seconds, read %j", (left, seconds, read) => {
    expect(secondsLeft(at(left), null, NOW)).toBe(seconds);
    expect(timeLeftWords(seconds)).toBe(read);
  });

  it.each([0, -1, -60_000])(
    "%i ms left: the count is spent, and the line says the request is about to run out",
    (left) => {
      expect(secondsLeft(at(left), null, NOW)).toBe(0);
      expect(secondsLeft(at(left), at(left - 180_000), NOW)).toBe(0);
    },
  );

  it("reads a spent count as about to run out, never as over", () => {
    expect(timeLeftWords(0)).toBe("About to run out");
    expect(timeLeftWords(-5)).toBe("About to run out");
    expect(ABOUT_TO_RUN_OUT).toBe("About to run out");
  });

  it("never counts more than the hold's own length", () => {
    // Held for 180 seconds. This device's clock is 10 minutes slow, so
    // the end looks 13 minutes away.
    expect(secondsLeft(at(780_000), at(600_000), NOW)).toBe(180);
    // A clock that is right, 19 seconds in: the real count.
    expect(secondsLeft(at(161_000), at(-19_000), NOW)).toBe(161);
    // Just held, to the millisecond.
    expect(secondsLeft(at(180_000), at(0), NOW)).toBe(180);
    // A clock a little slow: the hold's length, not a second more.
    expect(secondsLeft(at(185_000), at(5_000), NOW)).toBe(180);
  });

  it("counts by the end alone when the start cannot be read or makes no hold", () => {
    expect(secondsLeft(at(41_000), null, NOW)).toBe(41);
    expect(secondsLeft(at(41_000), "once", NOW)).toBe(41);
    // An end before its own start is no hold to cap by.
    expect(secondsLeft(at(41_000), at(60_000), NOW)).toBe(41);
    expect(secondsLeft(at(41_000), at(41_000), NOW)).toBe(41);
  });

  it("counts nothing for a request with no end it can read", () => {
    expect(readsAsTime(null)).toBe(false);
    expect(readsAsTime("soon")).toBe(false);
    expect(readsAsTime(at(0))).toBe(true);
  });
});
