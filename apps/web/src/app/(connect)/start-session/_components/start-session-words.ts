/** What the person must be sure of before going on, word for word. */
export const ONLY_IF_YOURS =
  "Only go on if you started this yourself, on your own computer, just now. Check the code matches the one your agent shows.";

/** For a code that finds no request, whatever the reason. */
export const NO_SUCH_CODE =
  "No request is waiting under that code. Check it against the one your agent shows, or ask the agent to run onecli connect again.";

/**
 * What a session is given, counted: "2 services", "1 service and 1
 * password manager". A password manager is counted apart: it is not one
 * of the vault's services.
 */
export const givenCount = (services: number, sources: number): string =>
  [
    services > 0 || sources === 0
      ? services === 1
        ? "1 service"
        : `${String(services)} services`
      : null,
    sources > 0
      ? sources === 1
        ? "1 password manager"
        : `${String(sources)} password managers`
      : null,
  ]
    .filter((part) => part !== null)
    .join(" and ");
