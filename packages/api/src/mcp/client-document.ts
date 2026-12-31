import { z } from "zod";
import { cleanLabel } from "../lib/clean-label";
import { safeFetch, type SafeFetcher } from "../lib/safe-fetch";

/**
 * A chat app's identity document (a Client ID Metadata Document): what the
 * app publishes at its client id. OneCLI reads it to learn where the app may
 * be sent back to. Nothing else in it decides anything: the name it gives
 * itself is shown as its own claim, and no logo of its is loaded.
 *
 * The document is read through the guarded fetch (`lib/safe-fetch.ts`), and
 * only for a person who is signed in, so an anonymous caller cannot make
 * this server fetch an address of their choosing.
 */

/** The longest address taken from an app: a client id, a return address. */
export const MAX_ADDRESS_LENGTH = 2048;

const MAX_NAME_LENGTH = 80;

/**
 * True for an address that can be a client id: https, with a path of its
 * own, no fragment and no credentials, written in its normal form (so no
 * `..` segment and no second spelling of one address).
 */
export const isClientId = (value: string): boolean => {
  if (value.length > MAX_ADDRESS_LENGTH || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    url.pathname !== "/" &&
    url.href === value
  );
};

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "localhost",
  "127.0.0.1",
  "[::1]",
]);

const isLoopback = (url: URL): boolean =>
  url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname);

/**
 * True for an address a browser may be sent back to: https, or http on this
 * same computer (an app that runs on the person's machine listens there).
 * Every other scheme is refused, `javascript:` among them: the consent page
 * sends the browser to this address.
 */
export const isReturnAddress = (value: string): boolean => {
  if (value.length > MAX_ADDRESS_LENGTH || !URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.hash === "" &&
    url.username === "" &&
    url.password === "" &&
    (url.protocol === "https:" || isLoopback(url))
  );
};

const documentSchema = z.object({
  client_id: z.string(),
  redirect_uris: z.array(z.string()).min(1),
  client_name: z.string().optional(),
});

export interface ClientDocument {
  clientId: string;
  redirectUris: readonly string[];
  /**
   * The name the app gives itself, as one line with nothing invisible in
   * it, cut short. Its own claim.
   */
  claimedName: string | null;
}

/**
 * Why a document was not taken. `unreachable`: no answer, or not a 200.
 * `invalid`: not a document, or one that names another client id.
 */
export type ClientDocumentIssue = "unreachable" | "invalid";

export type ClientDocumentAnswer =
  | { ok: true; document: ClientDocument }
  | { ok: false; issue: ClientDocumentIssue };

const parseDocument = (
  clientId: string,
  body: string,
): ClientDocument | null => {
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return null;
  }
  const parsed = documentSchema.safeParse(json);
  // A document that names another client id is that client's, not this one's.
  if (!parsed.success || parsed.data.client_id !== clientId) return null;
  const { client_name: name } = parsed.data;
  return {
    clientId,
    redirectUris: parsed.data.redirect_uris,
    claimedName: name === undefined ? null : cleanLabel(name, MAX_NAME_LENGTH),
  };
};

/**
 * How long a document that was read is kept by this process. An app's
 * document changes rarely, and one sign-in reads it twice (to show the
 * request, then to approve it), so the second read costs nothing.
 */
const KEPT_MS = 5 * 60 * 1000;
/** The most documents kept. The oldest goes first. */
const KEPT_MAX = 256;

const kept = new Map<string, { document: ClientDocument; until: number }>();

const keep = (document: ClientDocument, now: number): void => {
  kept.delete(document.clientId);
  if (kept.size >= KEPT_MAX) {
    const oldest = kept.keys().next();
    if (!oldest.done) kept.delete(oldest.value);
  }
  kept.set(document.clientId, { document, until: now + KEPT_MS });
};

/**
 * The identity document of `clientId`, read from its address or from what
 * this process kept. Only a good document is kept: a failure is asked again.
 */
export const readClientDocument = async (
  clientId: string,
  fetcher: SafeFetcher = safeFetch,
  now: number = Date.now(),
): Promise<ClientDocumentAnswer> => {
  const held = kept.get(clientId);
  if (held && held.until > now) return { ok: true, document: held.document };
  const fetched = await fetcher(clientId);
  if (!fetched.ok || fetched.status !== 200) {
    return { ok: false, issue: "unreachable" };
  }
  const document = parseDocument(clientId, fetched.body);
  if (!document) return { ok: false, issue: "invalid" };
  keep(document, now);
  return { ok: true, document };
};

/**
 * True when the document lists `returnAddress`. The match is exact, but for
 * an address on the person's own computer the port is not compared: such an
 * app listens on whatever port is free (RFC 8252 §7.3).
 */
export const listsReturnAddress = (
  document: ClientDocument,
  returnAddress: string,
): boolean => {
  if (!isReturnAddress(returnAddress)) return false;
  const asked = new URL(returnAddress);
  return document.redirectUris.some((listed) => {
    if (listed === returnAddress) return true;
    if (!isLoopback(asked) || !URL.canParse(listed)) return false;
    const url = new URL(listed);
    return (
      isLoopback(url) &&
      url.hostname === asked.hostname &&
      url.pathname === asked.pathname &&
      url.search === asked.search
    );
  });
};
