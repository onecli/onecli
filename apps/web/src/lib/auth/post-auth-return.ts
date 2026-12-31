import { RECORD_ID_RE } from "@onecli/api/lib/record-id";
import { readVaultLink, vaultLinkQuery } from "@/lib/dashboard/vault-link";
import {
  APPROVE_REQUEST_PARAM,
  CLAIM_PATH,
  shortVaultPath,
} from "@/lib/navigation";

/**
 * A return parked before sign-in (`postAuthCallbackUrl`): the page that sent
 * a signed-out person to sign in, so they come back to it after.
 *
 * Only the path is parked, never a query: a page's query can hold a value
 * (a code, a token) that must not end up in a logged URL. The exceptions are
 * rebuilt from known parts: a vault's short link, the terminal sign-in
 * link (`cliAuthReturn`) and the request an approve link names
 * (`approveReturn`). And only the pages listed here are taken back: the value sits in storage a script on this
 * origin could write, so anything else (another origin, a scheme, a
 * protocol-relative `//host`) is dropped, never followed.
 */
export const POST_AUTH_RETURN_KEY = "postAuthCallbackUrl";

/**
 * The claim page is parked as its bare path and nothing else: the token of
 * the agent's link is a fragment, which is never parked here. The page
 * keeps it itself (`lib/signup-claim/claim-link.ts`).
 */
const RETURN_PAGES = [CLAIM_PATH] as const;

/**
 * The page that answers one agent session's held calls
 * (`/approve/<vaultId>/<sessionId>`): two ids of ours and
 * nothing else. The ids are not secrets, and the page asks the API about
 * them before it shows anything.
 */
const APPROVE_PATH = /^\/approve\/[A-Za-z0-9_-]{1,64}\/[A-Za-z0-9_-]{1,64}$/;

/**
 * The page that answers a chat app's request to connect
 * (`/authorize/<requestId>`): one id of ours, a UUID, and nothing else.
 * The id is not a secret, and the page asks the API about it before it
 * shows anything.
 */
const AUTHORIZE_RETURN =
  /^\/authorize\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Park the current page to come back to after sign-in: its path, or a
 * link rebuilt with the parts of its query that it needs.
 */
export const parkReturn = (
  pathname: string,
  params?: Pick<URLSearchParams, "get">,
): void => {
  const back = params
    ? (vaultLinkReturn(pathname, params) ??
      cliAuthReturn(pathname, params) ??
      approveReturn(pathname, params))
    : null;
  if (back !== null) localStorage.setItem(POST_AUTH_RETURN_KEY, back);
  else if (isReturnPage(pathname)) {
    localStorage.setItem(POST_AUTH_RETURN_KEY, pathname);
  }
};

/** True for exactly one of the pages a sign-in may return to. */
export const isReturnPage = (value: string): boolean =>
  RETURN_PAGES.some((page) => page === value) ||
  APPROVE_PATH.test(value) ||
  isApproveReturn(value) ||
  AUTHORIZE_RETURN.test(value) ||
  isVaultLinkReturn(value) ||
  CLI_AUTH_RETURN.test(value);

/**
 * The return to park for a link to one waiting request
 * (`/approve/<vaultId>/<sessionId>?request=<id>`), or null for any other
 * page. Without its request the page would open on the oldest that waits,
 * and the person would answer one they did not come for. The id is not a
 * secret: the page shows a request only when the API lists it.
 */
export const approveReturn = (
  pathname: string,
  params: Pick<URLSearchParams, "get">,
): string | null => {
  const request = params.get(APPROVE_REQUEST_PARAM);
  if (!APPROVE_PATH.test(pathname) || !request || !RECORD_ID_RE.test(request))
    return null;
  return `${pathname}?${APPROVE_REQUEST_PARAM}=${request}`;
};

/** True for a value `approveReturn` could have built, and nothing else. */
const isApproveReturn = (value: string): boolean => {
  const [pathname = "", query = "", ...rest] = value.split("?");
  if (rest.length > 0) return false;
  return approveReturn(pathname, new URLSearchParams(query)) === value;
};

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

/** A vault's short link. A vault id is lower case letters, digits and `-`
 *  (an older vault's is a UUID). */
const VAULT_LINK_PATH = /^\/v\/([a-z0-9-]{1,64})\/?$/;

/** A vault's connect page (`/o/<org>/v/<vault>/connect`), what the short
 *  link opens once the vault is found. An organization id is the same
 *  shape as a vault's. */
const VAULT_CONNECT_PATH =
  /^\/o\/[a-z0-9-]{1,64}\/v\/([a-z0-9-]{1,64})\/connect\/?$/;

/**
 * The return to park for a vault's short link (`/v/<vault>?add=<app>` and
 * the like: what the gateway hands an agent), or null for any other page.
 * It keeps its query: without it what the agent asked for is lost. Rebuilt
 * from what the link reads as (an app, a host or an id, never a code or a
 * token), so nothing else in the address survives. A vault's connect page
 * parks as its short link too: the short link finds the vault again for
 * whoever signs in.
 */
export const vaultLinkReturn = (
  pathname: string,
  params: Pick<URLSearchParams, "get">,
): string | null => {
  const vault =
    pathname.match(VAULT_LINK_PATH)?.[1] ??
    pathname.match(VAULT_CONNECT_PATH)?.[1];
  if (!vault) return null;
  const query = vaultLinkQuery(readVaultLink(params));
  return query ? `${shortVaultPath(vault)}?${query}` : shortVaultPath(vault);
};

/** True for a value `vaultLinkReturn` could have built, and nothing else:
 *  it must read back to exactly itself. */
const isVaultLinkReturn = (value: string): boolean => {
  const [pathname = "", query = "", ...rest] = value.split("?");
  if (rest.length > 0) return false;
  return vaultLinkReturn(pathname, new URLSearchParams(query)) === value;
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
