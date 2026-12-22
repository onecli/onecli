import { beforeAll, describe, expect, it } from "vitest";
import {
  DEFAULT_SESSION_END,
  SESSION_END_OPTIONS,
  SESSION_MAX_SECONDS,
  SESSION_MIN_SECONDS,
  currentSessionEnd,
  isSessionEndChoice,
  sessionEndBody,
  sessionEndDayBounds,
  sessionEndDayProblem,
} from "./session-ends";

// Noon, local time, so a day's end is the same day in every time zone the
// suite runs in.
const NOW = new Date(2026, 11, 7, 12, 0, 0).getTime();

describe("the Ends choices of a new agent session", () => {
  it("offers six, in order, with 7 days as the default", () => {
    expect(SESSION_END_OPTIONS.map((option) => option.label)).toEqual([
      "In 1 hour",
      "In 1 day",
      "In 7 days",
      "In 30 days",
      "On a date",
      "When I end it",
    ]);
    expect(DEFAULT_SESSION_END).toBe("7d");
    expect(isSessionEndChoice("7d")).toBe(true);
    expect(isSessionEndChoice("forever")).toBe(false);
    // The lengths that were dropped are no choice any more.
    expect(isSessionEndChoice("8h")).toBe(false);
    expect(isSessionEndChoice("90d")).toBe(false);
  });

  it.each([
    ["1h", 3_600],
    ["1d", 86_400],
    ["7d", 604_800],
    ["30d", 2_592_000],
  ] as const)("%s sends expiresIn alone: %i seconds", (choice, seconds) => {
    expect(sessionEndBody(choice, "", NOW)).toEqual({ expiresIn: seconds });
  });

  it("a date still reaches the API's own limit, 90 days on", () => {
    const { max } = sessionEndDayBounds(NOW);
    expect(sessionEndDayProblem(max, NOW)).toBeNull();
    const body = sessionEndBody("date", max, NOW);
    expect(body).not.toBeNull();
    const at = body && "expiresAt" in body ? Date.parse(body.expiresAt) : 0;
    expect((at - NOW) / 1000).toBeLessThanOrEqual(SESSION_MAX_SECONDS);
    expect((at - NOW) / 1000).toBeGreaterThan(SESSION_MAX_SECONDS - 86_400);
  });

  it("no end sends noExpiry alone, whatever the day field holds", () => {
    expect(sessionEndBody("never", "2026-12-31", NOW)).toEqual({
      noExpiry: true,
    });
  });

  it("a date sends expiresAt alone: the last second of that day where the person is", () => {
    expect(sessionEndBody("date", "2026-12-31", NOW)).toEqual({
      expiresAt: new Date(2026, 11, 31, 23, 59, 59).toISOString(),
    });
    // Today is a day too: the session runs until tonight.
    expect(sessionEndBody("date", "2026-12-07", NOW)).toEqual({
      expiresAt: new Date(2026, 11, 7, 23, 59, 59).toISOString(),
    });
  });

  it.each([
    ["", "Choose a day."],
    ["soon", "Choose a day."],
    ["2026-02-31", "Choose a day."],
    ["2026-12-06", "Choose today or a later day."],
    ["2027-06-01", "A session ends within 90 days. Choose an earlier day."],
  ])("refuses the day %j, and says why", (day, problem) => {
    expect(sessionEndDayProblem(day, NOW)).toBe(problem);
    expect(sessionEndBody("date", day, NOW)).toBeNull();
  });

  it("a day with less than 5 minutes left is too soon", () => {
    const lateTonight = new Date(2026, 11, 7, 23, 58, 0).getTime();
    expect(sessionEndDayProblem("2026-12-07", lateTonight)).toBe(
      "Choose today or a later day.",
    );
  });

  it("bounds the date field by what the API takes", () => {
    const { min, max } = sessionEndDayBounds(NOW);
    expect(min).toBe("2026-12-07");
    expect(sessionEndDayProblem(min, NOW)).toBeNull();
    expect(sessionEndDayProblem(max, NOW)).toBeNull();
    // One day past the last one offered is refused.
    const [year, month, day] = max.split("-").map(Number);
    const next = new Date(year ?? 0, (month ?? 1) - 1, (day ?? 0) + 1);
    const nextDay = `${String(next.getFullYear())}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`;
    expect(sessionEndDayProblem(nextDay, NOW)).not.toBeNull();
  });
});

// The two limits are written as numbers here, so the browser's bundle does
// not carry the API's schema module. This test is what keeps them the API's.
describe("the end a session has now", () => {
  it("is its day where the person is", () => {
    expect(
      currentSessionEnd(new Date(2027, 0, 9, 15, 30).toISOString()),
    ).toEqual({ choice: "date", day: "2027-01-09" });
  });

  it("is When I end it for a session with no end", () => {
    expect(currentSessionEnd(null)).toEqual({ choice: "never", day: "" });
  });
});

describe("the limits of an end", () => {
  // The API's module is large: its first import can take seconds when
  // the whole suite runs at once. That is paid here, once, with a hook's
  // own allowance, so the case keeps the default limit and compares only.
  let api: typeof import("@onecli/api/lib/openapi/agent-sessions");
  beforeAll(async () => {
    api = await import("@onecli/api/lib/openapi/agent-sessions");
  }, 30_000);

  it("are the API's own", () => {
    expect(SESSION_MIN_SECONDS).toBe(api.MIN_SESSION_SECONDS);
    expect(SESSION_MAX_SECONDS).toBe(api.MAX_SESSION_SECONDS);
  });
});
