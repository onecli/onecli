import { readFileSync } from "node:fs";
import path from "node:path";
import { ORG_TO_SCREENS_REDIRECTS } from "./screens-redirects.js";
import { loadPrivateRedirects } from "./private-redirects.js";

// Parsed as packages/api/src/lib/edition.ts parseEdition does (trimmed,
// case-folded). Next loads this file with plain Node, so it cannot import that
// .ts module. next-config-bake.test.ts pins the two rules equal.
export const isHostedSetting = (raw) =>
  (raw ?? "").trim().toLowerCase() === "cloud";
// Two build-time switches, set by the build that needs them (the cloud
// image sets both in its Dockerfile, so it cannot be built without them).
// Unset keeps the self-host behaviour. Any other value fails the build: a
// typo must never quietly turn https into http.
const buildFlag = (name, unset) => {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return unset;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new Error(`${name} must be 1, 0, true or false, not "${raw}"`);
};
// The bare-domain fallbacks below become https URLs (the deployment
// terminates TLS in front of the web app).
const httpsRewrites = buildFlag("ONECLI_HTTPS_REWRITES", false);
// Next.js compresses its own responses (off when an edge in front does).
const compressResponses = buildFlag("ONECLI_COMPRESS", true);

// Build-time app version, exposed to the app as NEXT_PUBLIC_APP_VERSION (client +
// server, inlined by Next). Cloud stamps APP_VERSION (semver + short git sha, e.g.
// "1.38.0+f6cca6e5") as a build arg; onprem / self-host / local falls back to the
// monorepo root package.json version, else "dev". process.cwd() is apps/web here.
const resolveAppVersion = () => {
  if (process.env.APP_VERSION) return process.env.APP_VERSION;
  try {
    const pkg = JSON.parse(
      readFileSync(
        path.join(process.cwd(), "..", "..", "package.json"),
        "utf8",
      ),
    );
    return pkg.version || "dev";
  } catch {
    return "dev";
  }
};
const appVersion = resolveAppVersion();

// `next dev` only (see `rewrites` below): NODE_ENV is "development" exactly
// under the dev server, so production builds bake no rewrites at all.
const isDev = process.env.NODE_ENV === "development";

// Where the dev server proxies `/v1`, `/v2`, better-auth and the gateway to. These are
// the services' addresses on the local network — deliberately NOT the public
// `API_URL`/`GATEWAY_API_URL`: a dev who points those at a tunnel would send
// the proxy hop back out through the tunnel it came from (web → tunnel → web,
// a loop). The same internal-address vars the rest of the stack already uses.
const devApiUrl = (
  process.env.INTERNAL_API_URL ?? "http://localhost:10256"
).replace(/\/+$/, "");
const devGatewayUrl = (
  process.env.GATEWAY_INTERNAL_URL ?? "http://localhost:10255"
).replace(/\/+$/, "");

/** @type {import('next').NextConfig} */
const nextConfig = {
  output: "standalone",
  // `/settings` has no page of its own — it redirects to the first settings
  // section. Do it at the routing layer instead of an in-render server
  // `redirect()` in the page, which throws during render and can trip a React
  // hook-count mismatch (#310) in Next's AppRouter on client soft-navigation.
  // Cloud namespaces settings under /org/<id>, so this is OSS-only.
  async redirects() {
    return isCloud
      ? []
      : [
          {
            source: "/settings",
            destination: "/settings/instance",
            permanent: false,
          },
        ];
  },
  poweredByHeader: false,
  // ONECLI_COMPRESS off: the edge in front compresses. Self-host prod:
  // Next.js compresses.
  // Dev: OFF — the dev server's gzip middleware buffers proxied responses, and
  // the single-origin rewrites now carry the conversation SSE stream and the
  // approvals long-poll through it; compressing those would stall live chat
  // until the stream ended. Dev has no bandwidth concern to trade for it.
  compress: compressResponses && !isDev,
  serverExternalPackages: ["@onecli/db", "@1password/sdk"],
  env: {
    // The runtime edition, read by the app at runtime. Build behaviour comes
    // from the build flags above, never from this value.
    NEXT_PUBLIC_EDITION: process.env.NEXT_PUBLIC_EDITION || "onprem",
    NEXT_PUBLIC_APP_VERSION: appVersion,
    // Baked ONLY when a value was actually provided — full URLs first (what
    // CI passes), the bare-domain vars as a DEPRECATED fallback for
    // older build invocations. LEGACY(next-major): delete the fallback here
    // and the API_DOMAIN/GATEWAY_API_DOMAIN rows in turbo.json together
    // (ledger: packages/api/src/lib/public-origins.ts).
    //
    // No localhost fallback here, deliberately: an env{} key is INLINED into
    // the SERVER bundle too, where a baked localhost would read as a
    // configured override and beat the resolver's runtime derivation (the
    // prebuilt self-host image would advertise localhost regardless of
    // ONECLI_EXTERNAL_URL). Left un-baked, the server reads runtime env and
    // the browser bottoms out at the resolver's identical code default.
    ...(process.env.NEXT_PUBLIC_API_URL || process.env.API_DOMAIN
      ? {
          NEXT_PUBLIC_API_URL:
            process.env.NEXT_PUBLIC_API_URL ||
            `${httpsRewrites && process.env.NODE_ENV !== "development" ? "https" : "http"}://${process.env.API_DOMAIN}`,
        }
      : {}),
    ...(process.env.NEXT_PUBLIC_GATEWAY_API_URL ||
    process.env.GATEWAY_API_DOMAIN
      ? {
          NEXT_PUBLIC_GATEWAY_API_URL:
            process.env.NEXT_PUBLIC_GATEWAY_API_URL ||
            `${httpsRewrites && process.env.NODE_ENV !== "development" ? "https" : "http"}://${process.env.GATEWAY_API_DOMAIN}`,
        }
      : {}),
  },
  // `redirects()` carries MOVED routes only — never retired ones. The legacy
  // Rules page and the policyMode toggle still 404 like any other removed
  // route, because there is nowhere left to send them.
  //
  // The /p/ → /w/ rules exist only for the project→workspace rename
  // (temporary — remove with the compat layer, see
  // packages/api/src/lib/legacy-project-compat.ts): ids survived the rename
  // migration verbatim, so old /p/ deep links map 1:1 onto /w/.
  redirects: async () => [
    // First: the old organization addresses onto the 3.0 screens
    // (`screens-redirects.js`). The rules below run on what they answer.
    ...ORG_TO_SCREENS_REDIRECTS,
    // Then the private build's own pages, when it has them
    // (`private-redirects.js`); none in a build without them.
    ...(await loadPrivateRedirects()),
    // Every pre-rename deep link ever delivered (bookmarks, Slack approval
    // notifications, gateway-minted connect URLs). Permanent: /p/ is never
    // coming back, so a cached 308 stays correct even after this rule goes.
    // `:path+` (not `*`): a bare /p never existed, so it stays a plain 404
    // instead of a permanently-cached redirect to an equally-bare /w.
    { source: "/p/:path+", destination: "/w/:path+", permanent: true },
    // The docs' two hardcoded pre-org dashboard links.
    { source: "/projects", destination: "/", permanent: false },
    // The retired invite-your-team step's slot MOVED into the create step's
    // boot screen. /onboarding resumes by saved progress, so a mid-flow
    // refresh (or stale tab) lands on the right step instead of a 404
    // in the middle of first-run. Non-permanent: onboarding's shape is
    // the least settled surface we have.
    {
      source: "/onboarding/team",
      destination: "/onboarding",
      permanent: false,
    },
    // `/w/<id>/install` and every other old workspace address are a page
    // now (`w/[workspaceId]/[...rest]`): it asks `/v2` for the vault's
    // organization, which a redirect rule cannot. Old global connections
    // are in `ORG_TO_SCREENS_REDIRECTS`.
  ],
  //
  // `rewrites()` exists for exactly one reason: to serve the whole DEV stack
  // on a SINGLE ORIGIN. better-auth issues the session cookie for the host
  // that answered, and browsers scope cookies by host — so in dev, where the
  // dashboard (:10254), api-server (:10256) and gateway (:10255) are separate
  // processes, one tunnel (ngrok, Cloudflare Tunnel) in front of any single
  // port could never carry a session. Proxying the API's prefixes and the
  // gateway under the dev server's own origin means one tunnel to :10254
  // serves the whole product, and the cookie is always same-origin.
  //
  // Dev only: production self-hosts either share one hostname (ports differ —
  // cookies don't care) or split onto sibling subdomains, where the session
  // cookie spans the shared parent domain (see `resolveCookieDomain` in
  // @onecli/api). Production browsers talk to the api-server directly.
  //
  // `afterFiles`, never `beforeFiles`: the filesystem router must win first,
  // or these would shadow the dashboard's own `/auth/login`, `/auth/signup`,
  // `/auth/cli` pages and the `/v1/health` deploy probe. `/gw` is a stripped
  // prefix of our own invention — the gateway's browser routes live under
  // `/v1/*` too, so they'd collide with the api-server's without one. Dev-only
  // but edition-agnostic: a production deployment has its own edge routing,
  // but cloud DEV behind one tunnel needs the same single origin. For that
  // cloud-dev tunnel, set BOTH baked vars at dev-server start —
  // NEXT_PUBLIC_API_URL=<tunnel-origin> and
  // NEXT_PUBLIC_GATEWAY_API_URL=<tunnel-origin>/gw — since cloud skips the
  // runtime origin injection onprem gets; these rewrites then carry both legs.
  rewrites: !isDev
    ? undefined
    : async () => ({
        afterFiles: [
          { source: "/v1/:path*", destination: `${devApiUrl}/v1/:path*` },
          { source: "/v2/:path*", destination: `${devApiUrl}/v2/:path*` },
          { source: "/auth/:path*", destination: `${devApiUrl}/auth/:path*` },
          { source: "/gw/:path*", destination: `${devGatewayUrl}/:path*` },
        ],
      }),
  // The proxy above holds long-lived responses open — the approvals long-poll
  // sits silent for ~30s and the conversation stream is an indefinite SSE.
  // Next's proxy defaults to a 30s timeout, which would clip both; this is an
  // inactivity timeout, so heartbeat-bearing streams live indefinitely under
  // it. Inert outside dev (no rewrites exist to proxy).
  experimental: {
    proxyTimeout: 120_000,
    // A page visited in the last 30 seconds opens again from the router's
    // cache, with no server render to wait for (Back, a tab, the sidebar).
    // Next's default for dynamic pages is 0: every visit waits on the
    // server. The pages' server parts are layouts and guards; every screen
    // reads its data from `/v2` in the browser through React Query, which
    // keeps its own freshness and is invalidated by every write.
    staleTimes: {
      dynamic: 30,
    },
  },
};

export default nextConfig;
