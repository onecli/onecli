/**
 * The two ways to hand a session's token to an agent, in words. Kept apart
 * from the token screen so the lines can be tested without drawing.
 */

/** Where the agent runs, as the token screen asks it. */
export type TokenPlace = "variable" | "machine";

export interface TokenPlaceWords {
  /** The choice's words. */
  label: string;
  /** What the line's field is, for a screen reader. */
  fieldLabel: string;
  /** What its copy button does. */
  copyLabel: string;
  /** One line under the field: when to use it, or what to do next. */
  line: string;
}

export const TOKEN_PLACES: Record<TokenPlace, TokenPlaceWords> = {
  variable: {
    label: "An environment variable",
    fieldLabel: "The variables to set",
    copyLabel: "Copy the variables",
    line: "For a sandbox, a server or CI. Set both in the environment where the agent runs: the token, and the API it belongs to.",
  },
  machine: {
    label: "A machine with onecli",
    fieldLabel: "The command to run",
    copyLabel: "Copy the command",
    line: "Run it there, then paste the token. It is read from the terminal, never from the command.",
  },
};

export const isTokenPlace = (value: string): value is TokenPlace =>
  value in TOKEN_PLACES;

/**
 * The step after the variables: the one line that turns them into the
 * agent's proxy and trust settings. It fetches the API's connect script
 * (`/v1/install/connect`) and runs it, which writes `agent.env` and the
 * gateway's certificate files and adds a line to the shell profile that
 * reads them. The line holds no secret: the script reads the token from
 * `ONECLI_AGENT_TOKEN` in its environment. It is the same line the SDKs
 * give as `setupCommand` and the docs' sandbox guide shows.
 */
export const SETUP_STEP = {
  line: "Then run this there once, as the user the agent runs as. It sets the proxy, so the agent's calls go through OneCLI from the next shell on.",
  fieldLabel: "The setup command",
  copyLabel: "Copy the setup command",
  command:
    's=$(env -u CURL_CA_BUNDLE -u SSL_CERT_FILE curl --noproxy \'*\' -fsSL "$ONECLI_API_HOST/v1/install/connect") && printf %s "$s" | sh',
} as const;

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
 * The one line a person copies for a place. Each names the API the token
 * belongs to: a token says nothing of where it is from, and the CLI sends
 * one that comes with no API named to the hosted API, as it does a key, so
 * a self-host's token would go to another deployment. The variable line
 * carries the token, exported so that the setup command's script, a child
 * of the shell, can read it. The command never does: `onecli connect`
 * reads it from standard input, so it stays out of the shell's history and
 * the process list.
 */
export const tokenLine = (
  place: TokenPlace,
  token: string,
  apiOrigin: string,
): string => {
  const api = `ONECLI_API_HOST=${apiHostOf(apiOrigin)}`;
  return place === "variable"
    ? `export ${api} ONECLI_AGENT_TOKEN=${token}`
    : `${api} onecli connect --token -`;
};
