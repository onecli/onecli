/** The page the prompt sends the agent to. It holds every step, so the
 *  steps change there and never in the dashboard. */
export const AGENT_QUICKSTART_URL = "https://onecli.sh/docs/quickstart.md";

/** The hosted API. The CLI's own default, so the prompt need not name it. */
export const HOSTED_API_ORIGIN = "https://api.onecli.sh";

/**
 * A host the prompt can carry: letters, digits, dots, hyphens and
 * underscores, with an optional port. A URL may hold `$`, a quote or a
 * backtick in its host, and the agent puts the address in a shell, so
 * anything else is refused.
 */
const HOST_SHAPE = /^[A-Za-z0-9._-]+(:\d+)?$/;

/**
 * An email the prompt can carry: one `@`, with only letters, digits and
 * `. _ + -` around it, the characters the setup script lets through. The
 * line goes into an agent's prompt, so anything else leaves it out.
 */
const PLAIN_EMAIL = /^[A-Za-z0-9._+-]+@[A-Za-z0-9._-]+$/;

/** `apiOrigin` with no path, only http or https, and a plain host. */
const cleanOrigin = (apiOrigin: string): string | null => {
  try {
    const url = new URL(apiOrigin);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (!HOST_SHAPE.test(url.host)) return null;
    return url.origin;
  } catch {
    return null;
  }
};

/**
 * One secret-free line for everyone: read the quickstart and follow
 * it. A self-host adds its own API address, which the page tells the agent
 * to set before any command. The address ends up in a shell, so one the
 * prompt cannot carry safely gives no prompt at all.
 *
 * `signedInAs` is for a machine whose terminal already signed in: the
 * prompt then names that account, in the setup script's words, so an
 * agent that knows its person by another email carries on with the sign-in
 * instead of making another.
 */
export const buildConnectPrompt = (
  apiOrigin: string,
  signedInAs: string | null = null,
): string | null => {
  const origin = cleanOrigin(apiOrigin);
  if (!origin) return null;
  const lines = [
    `Use curl to read ${AGENT_QUICKSTART_URL}, then follow it to set up OneCLI for me.`,
    ...(origin === HOSTED_API_ORIGIN ? [] : [`My OneCLI API is at ${origin}`]),
    ...(signedInAs !== null && PLAIN_EMAIL.test(signedInAs)
      ? [`This terminal is already signed in to OneCLI as me: ${signedInAs}`]
      : []),
  ];
  return lines.join("\n");
};
