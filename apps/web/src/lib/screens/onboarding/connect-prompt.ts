/** The page the prompt sends the agent to. It holds every step, so the
 *  steps change there and never in the dashboard. */
export const AGENT_QUICKSTART_URL = "https://onecli.sh/docs/quickstart.md";

/** The hosted API. The CLI's own default, so the prompt need not name it. */
export const HOSTED_API_ORIGIN = "https://api.onecli.sh";

/**
 * A host the prompt can carry: letters, digits, dots, hyphens and
 * underscores, or an IPv6 address in brackets (hex digits, colons and
 * dots), with an optional port. A URL may hold `$`, a quote or a backtick
 * in its host, and the agent puts the address in a shell, so anything
 * else is refused. Brackets are plain in a shell assignment, which is
 * where the address goes (`ONECLI_API_HOST=<address>`).
 */
const HOST_SHAPE = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:.]+\])(:\d+)?$/;

/** `apiOrigin` with no path, only http or https, and a plain host. Null
 *  for one a shell line cannot carry safely. */
export const cleanOrigin = (apiOrigin: string): string | null => {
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
 * One secret-free paragraph for everyone: read the quickstart and follow
 * it. A self-host adds its own API address right after, which the page
 * tells the agent to set before any command. The address ends up in a
 * shell, so one the prompt cannot carry safely gives no prompt at all.
 */
export const buildConnectPrompt = (apiOrigin: string): string | null => {
  const origin = cleanOrigin(apiOrigin);
  if (!origin) return null;
  const read = `Use curl to read ${AGENT_QUICKSTART_URL}, then follow it to set up OneCLI for me.`;
  return origin === HOSTED_API_ORIGIN
    ? read
    : `${read} My OneCLI API is at ${origin}`;
};
