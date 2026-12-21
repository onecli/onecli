import { cleanOrigin, HOSTED_API_ORIGIN } from "./connect-prompt";

/** Installs the CLI. The same line for every deployment: the CLI comes
 *  from onecli.sh. */
export const CLI_INSTALL_COMMAND =
  "curl -fsSL https://onecli.sh/cli/install | sh";

/**
 * Signs the CLI in. A self-host names its API first: the CLI keeps the
 * address beside its key, so every later command goes there too. Null
 * for an address a shell line cannot carry safely.
 */
export const buildLoginCommand = (apiOrigin: string): string | null => {
  const origin = cleanOrigin(apiOrigin);
  if (!origin) return null;
  return origin === HOSTED_API_ORIGIN
    ? "onecli login"
    : `ONECLI_API_HOST=${origin} onecli login`;
};
