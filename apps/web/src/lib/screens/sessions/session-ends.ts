/**
 * "Ends": when a new agent session stops by itself. The choices of the New
 * agent session dialog and of the code page, and what each one sends. Kept
 * apart from the components so the rules can be tested without drawing.
 */

const MINUTE_S = 60;
const HOUR_S = 60 * MINUTE_S;
const DAY_S = 24 * HOUR_S;

/** The API's limits for an end: 5 minutes to 90 days from now. */
export const SESSION_MIN_SECONDS = 5 * MINUTE_S;
export const SESSION_MAX_SECONDS = 90 * DAY_S;

/** A length of time, a day the person names, or no end at all. */
export type SessionEndChoice =
  | "1h"
  | "8h"
  | "1d"
  | "7d"
  | "30d"
  | "90d"
  | "date"
  | "never";

export interface SessionEndOption {
  value: SessionEndChoice;
  label: string;
}

export const SESSION_END_OPTIONS: readonly SessionEndOption[] = [
  { value: "1h", label: "In 1 hour" },
  { value: "8h", label: "In 8 hours" },
  { value: "1d", label: "In 1 day" },
  { value: "7d", label: "In 7 days" },
  { value: "30d", label: "In 30 days" },
  { value: "90d", label: "In 90 days" },
  { value: "date", label: "On a date" },
  { value: "never", label: "When I end it" },
];

export const DEFAULT_SESSION_END: SessionEndChoice = "7d";

export const isSessionEndChoice = (value: string): value is SessionEndChoice =>
  SESSION_END_OPTIONS.some((option) => option.value === value);

const SECONDS: Record<Exclude<SessionEndChoice, "date" | "never">, number> = {
  "1h": HOUR_S,
  "8h": 8 * HOUR_S,
  "1d": DAY_S,
  "7d": 7 * DAY_S,
  "30d": 30 * DAY_S,
  "90d": 90 * DAY_S,
};

/** The end as the API takes it: exactly one of the three. */
export type SessionEndBody =
  | { expiresIn: number }
  | { expiresAt: string }
  | { noExpiry: true };

/** `day` ("2026-12-31", a date field's value) as the last moment of that
 *  day where the person is. Null: not a day. */
const endOfDay = (day: string): Date | null => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const [, year, month, date] = match;
  const at = new Date(
    Number(year),
    Number(month) - 1,
    Number(date),
    23,
    59,
    59,
  );
  // A day that does not exist (31 February) rolls into the next month.
  return at.getDate() === Number(date) ? at : null;
};

/** Why a day cannot be the end, in words for under the field. Null: it can. */
export const sessionEndDayProblem = (
  day: string,
  now: number = Date.now(),
): string | null => {
  if (day === "") return "Choose a day.";
  const at = endOfDay(day);
  if (!at) return "Choose a day.";
  const seconds = (at.getTime() - now) / 1000;
  if (seconds < SESSION_MIN_SECONDS) return "Choose today or a later day.";
  if (seconds > SESSION_MAX_SECONDS)
    return "A session ends within 90 days. Choose an earlier day.";
  return null;
};

/**
 * What a choice sends. `day` is read only for "On a date". Null: the day
 * is missing or outside the limits (`sessionEndDayProblem` says which).
 */
export const sessionEndBody = (
  choice: SessionEndChoice,
  day: string,
  now: number = Date.now(),
): SessionEndBody | null => {
  if (choice === "never") return { noExpiry: true };
  if (choice !== "date") return { expiresIn: SECONDS[choice] };
  if (sessionEndDayProblem(day, now) !== null) return null;
  const at = endOfDay(day);
  return at ? { expiresAt: at.toISOString() } : null;
};

const dayOf = (at: Date): string =>
  `${String(at.getFullYear())}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;

/**
 * The end a session has now, as a choice of the Ends field: its day where
 * the person is, or "When I end it" for a session with no end. Where the
 * Change end dialog starts.
 */
export const currentSessionEnd = (
  expiresAt: string | null,
): { choice: SessionEndChoice; day: string } =>
  expiresAt === null
    ? { choice: "never", day: "" }
    : { choice: "date", day: dayOf(new Date(expiresAt)) };

/** A date field's bounds for "On a date": today, and 90 days on. */
export const sessionEndDayBounds = (
  now: number = Date.now(),
): { min: string; max: string } => {
  return {
    min: dayOf(new Date(now)),
    // The last whole day that still ends inside the limit.
    max: dayOf(new Date(now + SESSION_MAX_SECONDS * 1000 - DAY_S * 1000)),
  };
};
