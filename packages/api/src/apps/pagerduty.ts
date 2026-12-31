import { ConnectInputError } from "./connect-input-error";
import type { AppDefinition } from "./types";

// PagerDuty REST API v2 with a REST API key (developer.pagerduty.com,
// Authentication). The key is sent as `Authorization: Token token=<key>`,
// not as a Bearer, so the gateway has its own strategy for it. OAuth exists
// but a Scoped OAuth app only works on the account that registered it until
// PagerDuty publishes it, so the API key is the connection method.
//
// Accounts live in one of two service regions, and a key works only on its
// own region's API host. Nothing in the key says which, so the user names it
// here, the probe below runs against that region, and the gateway rewrites
// the upstream host from the stored `region` (see the gateway host rewrite)
// so agents can keep calling the documented US base URL.

/** PagerDuty's service regions and the REST API host each one is served from. */
export const PAGERDUTY_API_HOSTS = {
  us: "api.pagerduty.com",
  eu: "api.eu.pagerduty.com",
} as const;

export type PagerDutyRegion = keyof typeof PAGERDUTY_API_HOSTS;

const isPagerDutyRegion = (value: string): value is PagerDutyRegion =>
  Object.hasOwn(PAGERDUTY_API_HOSTS, value);

/**
 * The region a submitted value names, or null for anything that is not one.
 * Only a normalized, known region may be stored: the gateway falls back to
 * US for anything else.
 */
export const normalizePagerDutyRegion = (
  raw: string,
): PagerDutyRegion | null => {
  const region = raw.trim().toLowerCase();
  return isPagerDutyRegion(region) ? region : null;
};

/** `GET /users/me`: the user behind a USER token, as read here. */
interface PagerDutyMeResponse {
  user?: { name?: string; email?: string; role?: unknown };
}

/** In a grant: PagerDuty was asked whose key it is, and named a role. */
const PAGERDUTY_GRANT_CHECKED = "pagerduty:checked";
/** In a grant: the key's user may change things, as far as the role says. */
const PAGERDUTY_WRITE = "pagerduty:write";

/**
 * The roles PagerDuty says change nothing, whatever else they are given:
 * Full Stakeholder and Limited Stakeholder, as the API names them. Both are
 * fixed roles, which a team or an object role cannot add to.
 */
const VIEW_ONLY_ROLES: ReadonlySet<string> = new Set([
  "read_only_user",
  "read_only_limited_user",
]);

/**
 * Every other role in PagerDuty's reference. An Observer is here too: it
 * responds to an incident assigned to it, and a team role can give it more.
 */
const OTHER_ROLES: ReadonlySet<string> = new Set([
  "admin",
  "owner",
  "user",
  "limited_user",
  "observer",
  "restricted_access",
]);

/** PagerDuty's answer to `GET /users/me`, or null when there was none. */
type MeAnswer = { status: number; me: PagerDutyMeResponse | null } | null;

/**
 * Asks PagerDuty whose key this is, once. Bounded, and never thrown out
 * of: a connect and a refresh both wait on it. Only PagerDuty's own host
 * is ever sent the key.
 */
const askMe = async (
  region: PagerDutyRegion,
  key: string,
): Promise<MeAnswer> => {
  try {
    const res = await fetch(`https://${PAGERDUTY_API_HOSTS[region]}/users/me`, {
      headers: {
        Authorization: `Token token=${key}`,
        Accept: "application/vnd.pagerduty+json;version=2",
      },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    const me =
      res.status === 200
        ? ((await res.json().catch(() => null)) as PagerDutyMeResponse | null)
        : null;
    return { status: res.status, me };
  } catch {
    return null;
  }
};

/**
 * What the answer says the key may do: a user's key is "restricted to your
 * own permissions", and the answer gives the user's role. Null when it
 * does not say: an account (General Access) key has no user and is answered
 * 400, read-only or not, so nothing is known of it. Null too for a role
 * PagerDuty's reference does not list, and when PagerDuty was not reached.
 */
const grantOf = (answer: MeAnswer): string[] | null => {
  if (answer?.status !== 200) return null;
  const role: unknown = answer.me?.user?.role;
  if (typeof role !== "string") return null;
  if (VIEW_ONLY_ROLES.has(role)) return [PAGERDUTY_GRANT_CHECKED];
  return OTHER_ROLES.has(role)
    ? [PAGERDUTY_GRANT_CHECKED, PAGERDUTY_WRITE]
    : null;
};

/** Asks again what a stored key may do (`grantOf`). */
const readGrant = async (
  credentials: Record<string, unknown>,
): Promise<string[] | null> => {
  const { access_token: key, region: storedRegion } = credentials;
  if (typeof key !== "string" || !key || typeof storedRegion !== "string")
    return null;
  const region = normalizePagerDutyRegion(storedRegion);
  return region ? grantOf(await askMe(region, key)) : null;
};

/**
 * A key as it connects: who it is and what it may do, from the one call.
 * GET /users/me names the user behind a User Token. A General Access
 * (account) key has no user, so PagerDuty answers 400 there, which is
 * still proof the key authenticated. Only 401 means a bad key (or a key
 * from the other region).
 */
const resolveConnect = async (fields: Record<string, string>) => {
  const apiKey = fields.apiKey?.trim() ?? "";
  const region = normalizePagerDutyRegion(fields.region ?? "");
  if (!region) {
    throw new ConnectInputError(
      'Region must be "us" or "eu" (where your PagerDuty account is hosted).',
    );
  }
  const regionTag = region.toUpperCase();
  const answer = await askMe(region, apiKey);
  if (answer?.status === 401) {
    throw new Error(
      `PagerDuty rejected this API key in the ${regionTag} region. Double-check the key, and that your account is hosted in ${regionTag}.`,
    );
  }
  const fallback: Record<string, unknown> = { tags: [regionTag] };
  const email = answer?.me?.user?.email;
  return {
    metadata: email
      ? {
          ...fallback,
          name: answer?.me?.user?.name ?? email,
          email,
          username: email,
        }
      : fallback,
    grant: grantOf(answer),
  };
};

export const pagerduty: AppDefinition = {
  id: "pagerduty",
  setupGuideUrl: "https://onecli.sh/docs/integrations/pagerduty",
  name: "PagerDuty",
  apiDocsUrl: "https://docs.pagerduty.com/developer/api/reference",
  apiSpecUrl:
    "https://raw.githubusercontent.com/PagerDuty/api-schema/main/reference/REST/openapiv3.json",
  // The PagerDuty "P" mark in the brand green, which reads on light and dark
  // backgrounds, so no darkIcon.
  icon: "/icons/pagerduty.svg",
  description:
    "Incident response and on-call. Read and manage incidents, services, schedules, and on-call rotations.",
  connectionMethod: {
    type: "api_key",
    // Key first: the connect handler stores fields[0] as `access_token`.
    // Region second: the gateway reads it from the stored credentials to pick
    // the upstream host.
    fields: [
      {
        name: "apiKey",
        label: "API key",
        description:
          "A General Access REST API key from Integrations → API Access Keys (admins only), or a user key from My Profile → User Settings. Choose a read-only key if agents only need to read.",
        placeholder: "<your PagerDuty REST API key>",
        secret: true,
        helpUrl:
          "https://support.pagerduty.com/main/docs/api-access-keys#generate-a-general-access-rest-api-key",
        helpLabel: "How to create an API key",
      },
      {
        name: "region",
        label: "Region",
        // A dropdown, US preselected: a key only works in its own region
        // and the key itself cannot tell us which.
        description:
          "Where your PagerDuty account is hosted. EU accounts sign in at <subdomain>.eu.pagerduty.com.",
        placeholder: "Select a region",
        secret: false,
        options: [
          { value: "us", label: "US (api.pagerduty.com)" },
          { value: "eu", label: "EU (api.eu.pagerduty.com)" },
        ],
        defaultValue: "us",
      },
    ],
    resolveConnect,
    // One thing a user's key can lack: a Stakeholder "can view objects but
    // cannot make modifications". Every other role keeps the writes, and an
    // account key says nothing.
    grant: {
      permissions: [
        {
          scope: PAGERDUTY_WRITE,
          name: "Make changes",
          description: "Act on incidents and change services and schedules",
          access: "write",
        },
      ],
      checked: PAGERDUTY_GRANT_CHECKED,
      read: readGrant,
      toolScopes: {
        read: [PAGERDUTY_GRANT_CHECKED],
        write: [PAGERDUTY_WRITE],
      },
      // An account is on a subdomain of its own, so there is no one address
      // for its users: PagerDuty's own page on roles, which says where they
      // are changed.
      page: "https://docs.pagerduty.com/account-admin/advanced-permissions",
      words: {
        link: "About roles",
        change: "Change the role of the key's user",
      },
      permissionsAreAll: true,
    },
  },
  labelHint: 'e.g. "read-only", "sre-team"',
};
