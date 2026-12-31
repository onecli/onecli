import { describe, expect, it } from "vitest";
import {
  restReasonSentence,
  restUntilLabel,
  restingUntil,
} from "./llm-rest-words";

// Times in the browser's zone: each is made from local parts.
const NOW = new Date(2026, 11, 21, 9, 0); // Mon Dec 21, 9:00 AM
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute).toISOString();

describe("when a rest ends", () => {
  it("says the time today, the weekday within a week, the date later", () => {
    expect(restingUntil(at(21, 15, 40), NOW)).toBe("Resting until 3:40 PM");
    expect(restUntilLabel(at(22, 9), NOW)).toBe("Tue 9:00 AM");
    expect(restUntilLabel(at(27, 23, 5), NOW)).toBe("Sun 11:05 PM");
    expect(restUntilLabel(at(29, 9), NOW)).toBe("Dec 29, 9:00 AM");
    expect(restUntilLabel("not a time", NOW)).toBe("");
  });
});

describe("why a key rests", () => {
  it("has one sentence per reason, and none when not known", () => {
    expect(restReasonSentence("plan_limit_reached")).toBe(
      "Its usage limit was reached.",
    );
    expect(restReasonSentence("rate_limited")).toBe(
      "Anthropic is rate limiting it.",
    );
    expect(restReasonSentence("key_refused")).toBe(
      "Anthropic refused it. Sign in again or replace it.",
    );
    expect(restReasonSentence("no_credit")).toBe("It is out of credit.");
    expect(restReasonSentence(null)).toBeNull();
  });
});
