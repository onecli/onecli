import type { LlmRestReason } from "@/lib/api/v2-llm-key-rests";

const DAY_MS = 24 * 60 * 60 * 1000;

const startOfDay = (at: Date) =>
  new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();

/**
 * When a rest ends, as the badge says it, in the browser's zone: "3:40 PM"
 * today, "Tue 9:00 AM" within a week, "Dec 29, 9:00 AM" later.
 */
export const restUntilLabel = (
  until: string,
  now: Date = new Date(),
): string => {
  const at = new Date(until);
  if (Number.isNaN(at.getTime())) return "";
  const time = at.toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
  const days = Math.round((startOfDay(at) - startOfDay(now)) / DAY_MS);
  if (days <= 0) return time;
  if (days < 7)
    return `${at.toLocaleDateString("en-US", { weekday: "short" })} ${time}`;
  return `${at.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
};

/** The badge: "Resting until 3:40 PM". */
export const restingUntil = (until: string, now?: Date): string =>
  `Resting until ${restUntilLabel(until, now)}`;

/** Why a key rests, as one sentence. Null: no reason to say. */
export const restReasonSentence = (reason: LlmRestReason): string | null => {
  switch (reason) {
    case "plan_limit_reached":
      return "Its usage limit was reached.";
    case "rate_limited":
      return "Anthropic is rate limiting it.";
    case "key_refused":
      return "Anthropic refused it. Sign in again or replace it.";
    case "no_credit":
      return "It is out of credit.";
    default:
      return null;
  }
};
