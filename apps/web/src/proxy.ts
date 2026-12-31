import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { isMissingSessionSecret } from "@onecli/api/lib/session-secret";
import { getApiInternalUrl } from "@onecli/api/lib/env";
import { isApiSurfacePath } from "@onecli/api/lib/api-surface";
import { SECRET_ENCRYPTION_KEY } from "@/lib/env";
import { localSignInPages, perRequestCsp } from "@private/request-policy";
import { buildCsp, createCspNonce } from "@/lib/csp";
import { CLAIM_PATH, ORG_PATH_RE } from "@/lib/navigation";
import { isGalleryEnabled } from "@/app/(dashboard)/design/_components/gallery-enabled";

type SetupErrorCode = "missing-auth-secret" | "missing-encryption-key";

/**
 * Returns the first configuration error found, or null if setup is valid.
 *
 * Google is deliberately NOT checked. Email and password is the floor on a
 * self-hosted deployment and Google is an extra button when it is configured,
 * so "no Google credentials" describes most installs rather than a fault.
 */
const getSetupError = (): SetupErrorCode | null => {
  if (!localSignInPages()) return null;

  // Nothing can sign a session. Reported here because otherwise the first
  // symptom is an unhandled error on every page: the identity layer refuses
  // to build without a secret.
  if (isMissingSessionSecret()) {
    return "missing-auth-secret";
  }

  // SECRET_ENCRYPTION_KEY is required for encrypting secrets
  if (!SECRET_ENCRYPTION_KEY) {
    return "missing-encryption-key";
  }

  return null;
};

/**
 * The dashboard's own pages under `/auth/*`, which must KEEP the setup-error
 * redirect below: they render HTML, and the setup screen is exactly the right
 * answer on a misconfigured install. Everything else under `/auth/` (and all
 * of `/v1/`, `/v2/`, `/mcp`, `/gw/`) is API surface the dev server proxies to the api-server
 * and gateway (`next.config.js` rewrites) — this middleware runs BEFORE those
 * rewrites, and their callers expect JSON or better-auth's own responses, not
 * a 307 to an HTML page; the API reports its own configuration errors.
 *
 * A prefix here covers its subroutes (`/auth/login` covers any
 * `/auth/login/<page>`).
 * `proxy.test.ts` pins this list against the filesystem router, so a new
 * `/auth/<page>` cannot silently lose its setup gate.
 */
export const WEB_AUTH_PAGES = [
  "/auth/login",
  "/auth/signup",
  "/auth/cli",
  "/auth/forgot-password",
  "/auth/reset-password",
];

const isWebAuthPage = (pathname: string): boolean =>
  WEB_AUTH_PAGES.some(
    (page) => pathname === page || pathname.startsWith(`${page}/`),
  );

/**
 * A page load, in the sense an edge router would use: only `GET`/`HEAD` can
 * render a dashboard page. Anything else on one of those paths is a form
 * submit meant for the api (`apiFormSubmitOnPagePath`).
 */
const isPageLoad = (method: string): boolean =>
  method === "GET" || method === "HEAD";

/**
 * The header Next stamps on a server-function call, which it POSTs to the
 * page the caller is on. The sign-in and sign-up screens make one (the
 * landing lookup that sends a new session straight to its agent), and that
 * POST is the dashboard's own business: forwarded, the api answers 404.
 */
const SERVER_FUNCTION_HEADER = "next-action";

/**
 * The api shares its path namespace with the dashboard's pages under
 * `/auth`: better-auth answers `POST /auth/reset-password` while the
 * dashboard renders `GET /auth/reset-password`. Every edge in front of a
 * self-host (Caddy, nginx, an Ingress, a Gateway API route) would otherwise
 * need a method-aware rule to split the two, and most cannot express one
 * (Ingress matches on path only). So the dashboard takes the whole page path
 * and forwards the non-page-load methods to the api itself, server-side,
 * over `API_INTERNAL_URL`. The browser never sees the hop: it posted to the
 * dashboard origin, and the api's response (set-cookie included) comes back
 * through the same connection. Self-host only: cloud's auth is the hosted sign-in and
 * has no better-auth endpoint to forward to.
 *
 * Only the exact page paths are forwarded, never their subroutes: a
 * subroute under a page (`/auth/login/<page>`) is also a dashboard page, and
 * the api's own `/auth/reset-password/<token>` is not a page at all (it is
 * routed to the api by `isProxiedApiPath` before this is consulted). Nor is
 * a server-function call, which the page itself answers.
 */
const apiFormSubmitOnPagePath = (request: NextRequest): URL | null => {
  if (!localSignInPages() || isPageLoad(request.method)) return null;
  if (request.headers.has(SERVER_FUNCTION_HEADER)) return null;
  const { pathname } = request.nextUrl;
  if (!WEB_AUTH_PAGES.includes(pathname)) return null;
  const target = new URL(getApiInternalUrl());
  target.pathname = pathname;
  target.search = request.nextUrl.search;
  return target;
};

/** What a program that fetches the claim link reads, in place of the page. */
const CLAIM_LINK_FOR_AGENTS =
  "This link is for your person. Give it to them, then run `onecli status`.\n";

/**
 * The programs that fetch a link pasted into a chat or a post, to draw its
 * card: WhatsApp (and Signal, under its name), Facebook, Messenger,
 * Instagram and iMessage (`facebookexternalhit`, `Facebot`, `Twitterbot`),
 * X, LinkedIn, Slack, Discord, Telegram, Teams and Skype, Google Chat,
 * Reddit, and the embed services behind Notion and others (Iframely,
 * Embedly). Most ask for no HTML.
 */
const LINK_PREVIEW_FETCHER =
  /WhatsApp\/|facebookexternalhit|Facebot|Twitterbot|LinkedInBot|Slackbot|Discordbot|TelegramBot|SkypeUriPreview|MicrosoftPreview|Google-PageRenderer|redditbot|Iframely|Embedly/i;

/**
 * The claim link, fetched by a program: a page load of `/claim` that does
 * not ask for HTML (a browser always does). An agent that fetches the link
 * it was given gets one line of markdown saying whose it is, not a page it
 * cannot use. Next's own fetches of the page (a navigation, a prefetch)
 * ask for no HTML either and carry `rsc`: they are the browser's.
 *
 * A chat app's link preview gets the page, for its card: the link is the
 * one an agent sends its person, and the page holds nothing a program that
 * only claims that name could use.
 *
 * The link's token is its fragment, which no client sends, so nothing here
 * could read it or answer with it.
 */
const isClaimLinkFetch = (request: NextRequest): boolean =>
  request.nextUrl.pathname === CLAIM_PATH &&
  isPageLoad(request.method) &&
  !request.headers.has("rsc") &&
  !(request.headers.get("accept") ?? "").includes("text/html") &&
  !LINK_PREVIEW_FETCHER.test(request.headers.get("user-agent") ?? "");

/** API surface the dev server proxies on (the api's prefixes, `/gw`, and
 *  `/auth/*` outside the dashboard's own pages). It skips the setup gate.
 *  The dashboard's `/authorize` pages are not under `/auth/` and keep it. */
export const isProxiedApiPath = (pathname: string): boolean => {
  if (isApiSurfacePath(pathname) || pathname.startsWith("/gw/")) return true;
  return pathname.startsWith("/auth/") && !isWebAuthPage(pathname);
};

/**
 * `response`, with what tells a browser never to draw it inside another
 * page's frame: the directive, and the older header for a browser that
 * does not know it. For a build that sends no policy of its own: the
 * hosted policy (`buildCsp`) carries the same directive. The dashboard
 * frames none of its own pages, and no other site has a reason to.
 *
 * Every page here has buttons that matter: Approve on a held call, a
 * permission, a key. Inside a frame, the page around it can draw its own
 * picture over them and take the click. Such a page can be served from
 * this computer, by an agent: the sign-in cookie is the site's whatever
 * the port, so the framed page is signed in. The directive names no
 * origin, so it needs none of the design a full policy does. Only the
 * browser is told: nothing goes on the request the page renders from.
 */
const neverFramed = (response: NextResponse): NextResponse => {
  response.headers.set("content-security-policy", "frame-ancestors 'none'");
  response.headers.set("x-frame-options", "DENY");
  return response;
};

export const proxy = (request: NextRequest) => {
  const { pathname } = request.nextUrl;

  // A local dashboard run against a remote deployment (`pnpm web:dev` sets
  // this) holds that deployment's database login, and a few pages read the
  // database before any session exists (a link looked up by its token).
  // A DNS-rebinding page names its own host while resolving to this
  // machine, so refuse every Host but the one the developer browses to.
  // Unset everywhere else: no effect on any deployed dashboard.
  const pinnedHost = process.env.WEB_DEV_PINNED_HOST;
  if (pinnedHost && request.headers.get("host") !== pinnedHost) {
    return new NextResponse("Unexpected Host", { status: 421 });
  }

  // The design gallery, switched off: a real 404 status. The page's own
  // `notFound()` gives the not-found body but a 200 under the dashboard
  // layout (measured: a pass-through layout there gives 404). Next sends
  // the status with the first streamed chunk, before the page's not-found
  // can change it (Next's streaming docs, "The HTTP contract").
  if (
    (pathname === "/design" || pathname.startsWith("/design/")) &&
    !isGalleryEnabled()
  ) {
    return new NextResponse("Not Found", { status: 404 });
  }

  // The same address answers a browser with the page, so nothing between
  // may keep this answer for the next caller.
  if (isClaimLinkFetch(request)) {
    return new NextResponse(CLAIM_LINK_FOR_AGENTS, {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "cache-control": "no-store",
        vary: "Accept, User-Agent",
      },
    });
  }

  // First: a form submit on one of the dashboard's own page paths is api
  // surface, like `/v1` and the rest of `/auth`. It bypasses the setup gate
  // (the api reports its own configuration errors to a form client; a 307 to
  // an HTML setup page is not a response one can use) and carries none of
  // the scope/CSP work below, which belongs on dashboard renders only.
  const apiTarget = apiFormSubmitOnPagePath(request);
  if (apiTarget) {
    return NextResponse.rewrite(apiTarget);
  }

  const error = getSetupError();

  if (pathname.startsWith("/setup-error")) {
    if (!error) {
      return NextResponse.redirect(new URL("/auth/login", request.url));
    }
    // Only a build with the local sign-in has a setup error: no policy.
    return neverFramed(NextResponse.next());
  }

  if (error && !isProxiedApiPath(pathname)) {
    return NextResponse.redirect(
      new URL(`/setup-error?code=${error}`, request.url),
    );
  }

  const requestHeaders = new Headers(request.headers);

  // Scope normally comes from the URL path (/o/<id>, /org/<id>). The app-connect
  // popup is a top-level window with no scoped path, so it carries scope in the
  // query string instead. Bridge that to the same headers: the popup's
  // ?vaultId must reach the downstream resolveWorkspaceContext (which validates
  // membership before trusting either source). Otherwise the connect page checks
  // the viewer's default vault and wrongly reports "Configuration required"
  // for credentials stored on the popup's vault. The header keeps its wire
  // name, x-workspace-id.
  const { searchParams } = request.nextUrl;
  const fromQuery = pathname.startsWith("/app-connect");

  const vaultId = fromQuery ? searchParams.get("vaultId") : null;
  if (vaultId) {
    requestHeaders.set("x-workspace-id", vaultId);
  }

  const orgId =
    pathname.match(ORG_PATH_RE)?.[1] ||
    (fromQuery ? searchParams.get("orgId") : null);
  if (orgId) {
    requestHeaders.set("x-organization-id", orgId);
  }

  // Never trust an inbound x-nonce: the layout stamps it into script tags,
  // so only the value minted below may reach it (cloud overwrites; onprem
  // must not let a client-supplied one through).
  requestHeaders.delete("x-nonce");

  // Cloud: per-request nonce CSP (OC-01). The header must be on the
  // FORWARDED REQUEST — Next.js parses it during SSR and stamps the nonce
  // onto every script it emits — and mirrored onto the response so the
  // browser enforces the same policy. `x-nonce` hands the value to server
  // components (the layout) for scripts Next does not own. Onprem sends no
  // nonce policy: one there is a follow-up with its own design (self-host
  // origins are runtime-configured). It sends the frame directive alone,
  // below.
  if (perRequestCsp()) {
    const nonce = createCspNonce();
    const csp = buildCsp(nonce);
    requestHeaders.set("x-nonce", nonce);
    requestHeaders.set("content-security-policy", csp);

    const response = NextResponse.next({
      request: { headers: requestHeaders },
    });
    response.headers.set("content-security-policy", csp);
    return response;
  }

  return neverFramed(
    NextResponse.next({
      request: { headers: requestHeaders },
    }),
  );
};

export const config = {
  matcher: [
    // Match all routes except static files and _next. The dashboard serves
    // no API surface of its own: /v1 lives on the api-server, and sign-in
    // moved there with it.
    "/((?!_next/static|_next/image|favicon.ico|.*\\.).*)",
  ],
};
