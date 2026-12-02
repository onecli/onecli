import { agentConnectQuery, readAgentConnect } from "@/lib/agent-connect-link";
import { workspacePath } from "@/lib/navigation";

/**
 * A return parked before sign-in (`postAuthCallbackUrl`): the page that sent
 * a signed-out person to sign in, so they come back to it after.
 *
 * Only the path is parked, never a query: a page's query can hold a value
 * (a code, a token) that must not end up in a logged URL. The exceptions are
 * rebuilt from known parts: an agent's connect link, and the terminal
 * sign-in link (`cliAuthReturn`). And only the pages listed here are taken
 * back: the value sits in storage a script on this
 * origin could write, so anything else (another origin, a scheme, a
 * protocol-relative `//host`) is dropped, never followed.
 */
export const POST_AUTH_RETURN_KEY = "postAuthCallbackUrl";

const RETURN_PAGES = ["/connect-agent"] as const;

/**
 * Park the current page to come back to after sign-in: its path, or an
 * agent's connect link rebuilt with its query (`agentConnectReturn`).
 */
export const parkReturn = (
  pathname: string,
  params?: Pick<URLSearchParams, "get">,
): void => {
  const back = params
    ? (agentConnectReturn(pathname, params) ?? cliAuthReturn(pathname, params))
    : null;
  if (back !== null) localStorage.setItem(POST_AUTH_RETURN_KEY, back);
  else if (isReturnPage(pathname)) {
    localStorage.setItem(POST_AUTH_RETURN_KEY, pathname);
  }
};

/** True for exactly one of the pages a sign-in may return to. */
export const isReturnPage = (value: string): boolean =>
  RETURN_PAGES.some((page) => page === value) ||
  isAgentConnectReturn(value) ||
  CLI_AUTH_RETURN.test(value);

/** The page a terminal's sign-in link opens. */
const CLI_AUTH_PATH = "/auth/cli";
/** The code `onecli login` puts in its link: 32 lower case hex characters. */
const CLI_AUTH_CODE = /^[0-9a-f]{32}$/;
const CLI_AUTH_RETURN = /^\/auth\/cli\?code=[0-9a-f]{32}$/;

/**
 * The return to park for a terminal's sign-in link (`/auth/cli?code=…`), or
 * null for any other page. Without it a signed-out person signs in and lands
 * on their dashboard, with the terminal still waiting. The code is kept: it
 * is the address the person already opened, it works once, for 5 minutes,
 * and only for a signed-in person who then confirms. Rebuilt from the code
 * alone, so nothing else in the address survives.
 */
export const cliAuthReturn = (
  pathname: string,
  params: Pick<URLSearchParams, "get">,
): string | null => {
  const code = params.get("code");
  if (pathname !== CLI_AUTH_PATH || !code || !CLI_AUTH_CODE.test(code)) {
    return null;
  }
  return `${CLI_AUTH_PATH}?code=${code}`;
};

/** The connections page of a vault, as an agent's connect link names it.
 *  A vault id is lower case letters, digits and `-` (an older vault's is a
 *  UUID). */
const AGENT_CONNECT_PATH = /^\/w\/([a-z0-9-]{1,64})\/connections\/?$/;

/**
 * The return to park for an agent's connect link
 * (`/w/<vault>/connections?connect=<app>&…`), or null for any other page.
 * It is the one parked return that keeps a query: without it the app the
 * agent asked for is lost. Rebuilt from the app and the agent alone (ids and
 * a name, never a code or a token), so nothing else in the address survives.
 */
export const agentConnectReturn = (
  pathname: string,
  params: Pick<URLSearchParams, "get">,
): string | null => {
  const vault = pathname.match(AGENT_CONNECT_PATH)?.[1];
  const request = readAgentConnect(params);
  if (!vault || request === null) return null;
  return `${workspacePath(vault, "connections")}?${agentConnectQuery(request)}`;
};

/** True for a value `agentConnectReturn` could have built, and nothing
 *  else: the query must read back to exactly itself. */
const isAgentConnectReturn = (value: string): boolean => {
  const [pathname = "", query, ...rest] = value.split("?");
  if (query === undefined || rest.length > 0) return false;
  return agentConnectReturn(pathname, new URLSearchParams(query)) === value;
};

/** The join link, the only parked return that keeps a query. */
const LINK_RETURN = /^\/join\?token=[\w%.-]+$/;

/**
 * True for a path the sign-in screen may follow from storage: a return page
 * or a join link. Never another origin, a scheme or `//host`.
 */
export const isSignInReturn = (value: string): boolean =>
  isReturnPage(value) || LINK_RETURN.test(value);

/**
 * A slot the sign-in screen may follow, or null. A value that is not an
 * in-app return is cleared, so it is never tried again.
 */
export const readSignInReturn = (key: string): string | null => {
  const value = localStorage.getItem(key);
  if (value === null || isSignInReturn(value)) return value;
  localStorage.removeItem(key);
  return null;
};

/**
 * The parked page, taken once: the slot is cleared whatever it held. Null
 * when nothing is parked or what is parked is not a return page.
 */
export const takeParkedReturn = (): string | null => {
  const parked = localStorage.getItem(POST_AUTH_RETURN_KEY);
  if (parked === null) return null;
  localStorage.removeItem(POST_AUTH_RETURN_KEY);
  return isReturnPage(parked) ? parked : null;
};
