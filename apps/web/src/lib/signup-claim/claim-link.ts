import { CLAIM_PATH } from "@/lib/navigation";
import { replaceUrl } from "@/lib/shallow-url";

/**
 * The link an agent hands its person: `/claim#oc_claim_…`. The token is
 * in the fragment, which a browser never sends to a server, so it is in no
 * access log and no `Referer`. This file is the only reader of it.
 *
 * The token leaves the address bar the moment it is read, so it is not
 * kept in history or copied with the address. It then lives in two places
 * only: the page's own memory, and this tab's `sessionStorage`, so it is
 * still there when the person comes back from signing in. That storage is
 * this origin's and this tab's alone: another site, another tab and a new
 * window see nothing. It is forgotten when the claim is done, when the
 * link turns out dead or claimed, when another link is opened, and after
 * `KEEP_MS` whatever happens.
 */

/** The prefix, then the token's 43 letters and digits. */
const CLAIM_TOKEN = /^oc_claim_[0-9A-Za-z]{43}$/;

const STORAGE_KEY = "onecli.claim-link";

/** How long a token waits for its person to sign in: time for a new
 *  account and its mailed code, and no longer. */
const KEEP_MS = 30 * 60_000;

/** What the address a person opened holds. */
export type ClaimLink =
  /** The agent's link, or one read before signing in. */
  | { kind: "token"; claimToken: string }
  /** A fragment that is no claim token: a link cut short when copied. */
  | { kind: "broken" }
  /** `/claim` alone: the mailed link. The page asks for the code. */
  | { kind: "none" };

/** The tab's storage, or null where the browser gives none (it may throw).
 *  The link then works for this page view and not across a sign-in. */
const tabStorage = (): Storage | null => {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
};

const keep = (claimToken: string): void => {
  try {
    tabStorage()?.setItem(
      STORAGE_KEY,
      JSON.stringify({ claimToken, until: Date.now() + KEEP_MS }),
    );
  } catch {
    // Storage is full or switched off: the page still holds the token.
  }
};

/** The token kept before a sign-in, while it is still fresh. */
const kept = (): string | null => {
  const raw = tabStorage()?.getItem(STORAGE_KEY) ?? null;
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (
      typeof value === "object" &&
      value !== null &&
      "claimToken" in value &&
      "until" in value &&
      typeof value.claimToken === "string" &&
      typeof value.until === "number" &&
      CLAIM_TOKEN.test(value.claimToken) &&
      value.until > Date.now()
    )
      return value.claimToken;
  } catch {
    // Not what this file wrote: dropped below.
  }
  forgetClaimLink();
  return null;
};

/** Forgets the kept token. */
export const forgetClaimLink = (): void => {
  try {
    tabStorage()?.removeItem(STORAGE_KEY);
  } catch {
    // Nothing was kept.
  }
};

/**
 * Reads the link the page was opened with, in the browser. A fragment is
 * taken off the address at once, whatever it holds, and replaces anything
 * kept from an earlier link. With no fragment, the token kept before a
 * sign-in is the link.
 */
export const takeClaimLink = (): ClaimLink => {
  const fragment = window.location.hash.slice(1);
  if (fragment === "") {
    const claimToken = kept();
    return claimToken === null
      ? { kind: "none" }
      : { kind: "token", claimToken };
  }
  replaceUrl(CLAIM_PATH);
  if (!CLAIM_TOKEN.test(fragment)) {
    forgetClaimLink();
    return { kind: "broken" };
  }
  keep(fragment);
  return { kind: "token", claimToken: fragment };
};
