/**
 * The two places of a session's token, in words. Kept apart from the
 * token screen so the lines can be tested without drawing.
 */
import { HOSTED_API_ORIGIN } from "@/lib/screens/onboarding/connect-prompt";

/** Where the agent runs, as the token screen asks it. */
export type TokenPlace = "terminal" | "env";

export const TOKEN_PLACES: Record<TokenPlace, string> = {
  terminal: "In a terminal",
  env: "In CI or Docker",
};

export const isTokenPlace = (value: string): value is TokenPlace =>
  value in TOKEN_PLACES;

/**
 * The API's address as the CLI takes it in `ONECLI_API_HOST`: scheme and
 * host, no path. `origin` is the address the dashboard's own API client
 * calls, never the page's: on the hosted product the two are different
 * hosts.
 */
export const apiHostOf = (origin: string): string => {
  try {
    return new URL(origin).origin;
  } catch {
    return origin;
  }
};

/**
 * The API a token or a key belongs to, when the CLI must be told: a
 * token says nothing of where it is from, and the CLI sends one that
 * comes with no API named to the hosted API. Null on the hosted API.
 */
export const selfHostApi = (apiOrigin: string): string | null => {
  const host = apiHostOf(apiOrigin);
  return host === HOSTED_API_ORIGIN ? null : host;
};

/**
 * Connects a terminal with a token. `onecli connect` reads it from
 * standard input, so it stays out of the shell's history and the process
 * list.
 */
export const connectCommand = (apiOrigin: string): string => {
  const api = selfHostApi(apiOrigin);
  return `${api ? `ONECLI_API_HOST=${api} ` : ""}onecli connect --token -`;
};

/** Connects CI or a container, with the token in `ONECLI_AGENT_TOKEN`. */
export const FROM_ENV_COMMAND = "onecli connect --from-env";
