/**
 * Centralized environment variable access for the API package.
 *
 * Reads both `X` and `NEXT_PUBLIC_X` variants so this works in both
 * Next.js (where build-time NEXT_PUBLIC_ prefix is required) and
 * standalone Node.js (where plain env vars are used).
 */

import {
  firstConfigured,
  apiOrigin,
  gatewayHttpOrigin,
} from "./public-origins";

// ── App URLs ────────────────────────────────────────────────────────────
//
// The public URLs live in `public-origins.ts` (the one resolver): use
// `appOrigin()` / `apiOrigin()` / `gatewayHttpOrigin()` / `agentProxyAddress()`
// for advertise-plane values, and `configuredAppUrl()` / `configuredApiUrl()`
// (via `lib/app-origin.ts`) when "was anything configured?" matters. The old
// module-load constants were deleted deliberately: they defaulted to
// localhost, so no caller could tell configured from defaulted.

const isLoopbackOrigin = (origin: string): boolean => {
  try {
    const { hostname } = new URL(origin);
    return (
      hostname === "localhost" ||
      hostname.endsWith(".localhost") ||
      hostname === "127.0.0.1" ||
      hostname === "[::1]"
    );
  } catch {
    return false;
  }
};

/**
 * An address of the gateway that the api may present
 * `GATEWAY_INTERNAL_SECRET` to, or `null` when it knows none. Only an
 * address the operator named as internal (`GATEWAY_INTERNAL_URL`), or a
 * gateway on this same machine. Never the public gateway origin: a request
 * to it crosses whatever sits in front (a CDN, a firewall that logs
 * headers), and the secret must not.
 */
export const getGatewayPrivateUrl = (): string | null => {
  const configured = firstConfigured(process.env.GATEWAY_INTERNAL_URL);
  if (configured) return configured;
  const origin = gatewayHttpOrigin();
  return isLoopbackOrigin(origin) ? origin : null;
};

/**
 * Server-side address of the api (the dashboard's forward of form submits on
 * its own `/auth/<page>` paths): the same shape as the gateway's. An explicit
 * internal override for layouts where the public URL isn't routable from the
 * dashboard process (compose and the Helm chart point it at the api service),
 * else the public api origin. An origin only (`scheme://host[:port]`): any
 * path on it is dropped when the forward joins its own.
 */
export const getApiInternalUrl = (): string =>
  firstConfigured(process.env.API_INTERNAL_URL) ?? apiOrigin();

// ── Auth & Encryption ───────────────────────────────────────────────────

/**
 * Signs self-hosted session cookies (better-auth), and is the HMAC key the
 * gateway verifies them with. Required on a self-hosted deployment — without
 * it nobody can sign in. Unset on cloud, which authenticates with the hosted
 * sign-in.
 */
export const BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET ?? "";

// UNSUBSCRIBE_TOKEN_SECRET is deliberately NOT exported here: the
// unsubscribe-token service reads it at call time and FAILS CLOSED when
// empty (an HMAC keyed by "" is forgeable — anyone could mint unsubscribe
// links). Empty ⇒ no tokens are minted, outgoing mail omits the
// List-Unsubscribe headers, and no token verifies. Set a real value in any
// deployment that sends email; rotating it invalidates live links.

export const SECRET_ENCRYPTION_KEY = process.env.SECRET_ENCRYPTION_KEY ?? "";

/**
 * Old local keys, comma separated, that a stored value may still name while
 * the key is rotated. Parsed and checked in `lib/crypto-old-keys.ts`.
 */
export const SECRET_ENCRYPTION_KEYS_OLD =
  process.env.SECRET_ENCRYPTION_KEYS_OLD ?? "";

/**
 * Which format new stored values are written in: `v2` (the default) or
 * `v1`. Parsed and checked in `lib/ciphertext-write-format.ts`.
 */
export const SECRET_ENCRYPTION_FORMAT =
  process.env.SECRET_ENCRYPTION_FORMAT ?? "";

/** Shared secret the gateway presents to the internal `/v1/internal/*` endpoints. */
export const GATEWAY_INTERNAL_SECRET =
  process.env.GATEWAY_INTERNAL_SECRET ?? "";

/** The secret stored credential hashes are keyed by (`lib/credentials.ts`). */
export const CREDENTIAL_PEPPER_SECRET =
  process.env.CREDENTIAL_PEPPER_SECRET ?? "";

/** Earlier values of `CREDENTIAL_PEPPER_SECRET`, comma-separated. Optional. */
export const CREDENTIAL_PEPPER_SECRET_OLD =
  process.env.CREDENTIAL_PEPPER_SECRET_OLD ?? "";

export const OAUTH_STATE_SECRET = process.env.OAUTH_STATE_SECRET ?? "";

export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID ?? "";

export const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET ?? "";

// The hosted sign-in pool, staff notice hook and key service are read by the
// private build only (`private/env.ts`).

// ── Cloud: Notifications ────────────────────────────────────────────────

export const RESEND_API_KEY = process.env.RESEND_API_KEY ?? "";

// The Resend webhook signing secrets (svix `whsec_…`, one PER ENDPOINT from
// the Resend dashboard) are deliberately not exported here: the intake reads
// them at call time and FAILS CLOSED — unset ⇒ that route rejects everything,
// so deployments that never configure them (all self-hosts by default) expose
// no unauthenticated write surface.
//   RESEND_WEBHOOK_SECRET          → POST /v1/webhooks/resend
//   RESEND_INBOUND_WEBHOOK_SECRET  → POST /v1/webhooks/inbound
// Each accepts a whitespace/comma separated list, so a rotation can keep the
// old secret valid alongside the new one.

export const ENVIRONMENT = process.env.ENVIRONMENT ?? "dev";

// ── Gateway TLS ─────────────────────────────────────────────────────────

export const GATEWAY_CA_CERT = process.env.GATEWAY_CA_CERT ?? "";

export const GATEWAY_CA_PEM_FILE = process.env.GATEWAY_CA_PEM_FILE ?? "";

// ── Egress identity ─────────────────────────────────────────────────────

const IPV4_LITERAL =
  /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/**
 * Parse the comma-joined published egress address list. Exported for its
 * tests; the module-load constant below is what routes read.
 *
 * Strict on purpose: the addresses are a security artifact customers copy
 * into firewalls, so a malformed entry (a typo, an IPv6 literal, a `/32`
 * suffix, a trailing comma, a duplicate) throws at boot rather than serving
 * a wrong list. Unset or blank ⇒ `[]` ⇒ the feed is not published, which is
 * the self-host posture: a self-hoster's addresses are their own business.
 */
export const parseEgressIpv4Addresses = (raw: string | undefined): string[] => {
  if (raw === undefined || raw.trim() === "") return [];
  const entries = raw.split(",").map((s) => s.trim());
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry === "") {
      throw new Error(
        `EGRESS_IPV4_ADDRESSES has an empty entry (trailing or doubled comma): ${JSON.stringify(raw)}`,
      );
    }
    if (!IPV4_LITERAL.test(entry)) {
      throw new Error(
        `EGRESS_IPV4_ADDRESSES entry is not an IPv4 address: ${JSON.stringify(entry)}`,
      );
    }
    if (seen.has(entry)) {
      throw new Error(`EGRESS_IPV4_ADDRESSES lists ${entry} twice`);
    }
    seen.add(entry);
  }
  return entries;
};

/**
 * The published egress addresses this deployment calls out from, served by
 * `GET /v1/instance/egress`. Cloud injects them from the egress-identity
 * stack; empty everywhere else (the route 404s).
 */
export const EGRESS_IPV4_ADDRESSES = parseEgressIpv4Addresses(
  process.env.EGRESS_IPV4_ADDRESSES,
);

/**
 * The region the published egress addresses live in, for the feed's
 * `region` field. Set explicitly by whoever publishes egress (cloud: the
 * api-server stack, from its own stack region) — deliberately NOT derived
 * from `AWS_REGION`, which no api production code reads and which would
 * make the feed depend on SDK tooling env. Unset or blank ⇒ `null`.
 */
export const EGRESS_REGION = firstConfigured(process.env.EGRESS_REGION) ?? null;

// ── Logging & Runtime ───────────────────────────────────────────────────

export const LOG_LEVEL = process.env.LOG_LEVEL ?? "info";

export const NODE_ENV = process.env.NODE_ENV ?? "development";

export const HOME = process.env.HOME ?? "";
