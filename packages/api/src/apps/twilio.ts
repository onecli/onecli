import {
  TWILIO_GRANT_CHECKED,
  TWILIO_KEY_PERMISSIONS,
  TWILIO_TOOL_SCOPES,
  twilioGrantOf,
} from "./twilio-grant";
import { ConnectInputError } from "./connect-input-error";
import type { AppDefinition, OAuthExchangeResult } from "./types";

// Twilio REST APIs with HTTP Basic auth (twilio.com/docs/usage/requests-to-twilio).
// The recommended credential is an API key: its SID (SK…) is the username and
// its secret the password. The Account SID (AC…) with the Auth Token works the
// same way, so both are accepted in the same two fields.
//
// Credentials are per region: an API key or Auth Token from US1 is refused in
// IE1 and AU1, and the reverse (twilio.com/docs/global-infrastructure). The
// user names the region, the probe below runs there, and the gateway rewrites
// any Twilio product host to that region's (see the gateway host rewrite).
//
// The connect step stores `access_token` as the joined `sid:secret` pair, the
// form the gateway's Basic strategy encodes, and `region` for the rewrite.
// The Account SID becomes the connection's label, because every 2010 API path
// is `/2010-04-01/Accounts/{AccountSid}/…` and an agent cannot guess it.

/** Twilio's processing regions and the API host each one answers on. */
const TWILIO_API_HOSTS = {
  us1: "api.twilio.com",
  ie1: "api.dublin.ie1.twilio.com",
  au1: "api.sydney.au1.twilio.com",
} as const;

type TwilioRegion = keyof typeof TWILIO_API_HOSTS;

const isTwilioRegion = (value: string): value is TwilioRegion =>
  Object.hasOwn(TWILIO_API_HOSTS, value);

/**
 * The region a submitted value names, or null for anything that is not one.
 * Only a normalized, known region may be stored: the gateway falls back to
 * US1 for anything else.
 */
export const normalizeTwilioRegion = (raw: string): TwilioRegion | null => {
  const region = raw.trim().toLowerCase();
  return isTwilioRegion(region) ? region : null;
};

// Twilio's SID shape: a two-letter uppercase prefix and 32 hex characters.
const ACCOUNT_SID = /^AC[0-9a-fA-F]{32}$/;
const KEY_SID = /^SK[0-9a-fA-F]{32}$/;

/** The `account_sid` of a `Balance.json` answer, when it is a real one. */
const accountSidOf = (body: unknown): string | undefined => {
  const sid =
    typeof body === "object" && body !== null && "account_sid" in body
      ? body.account_sid
      : undefined;
  return typeof sid === "string" && ACCOUNT_SID.test(sid) ? sid : undefined;
};

const basicAuth = (sid: string, secret: string): string =>
  `Basic ${Buffer.from(`${sid}:${secret}`).toString("base64")}`;

/**
 * Asks Twilio what an API key may do: its own Key resource, which holds a
 * Restricted key's permissions (`twilio-grant`). Null when Twilio does not
 * say:
 * - The Account SID with the Auth Token is not a key, so there is none to
 *   read.
 * - A key of IE1 or AU1. The Key resource is documented on `iam.twilio.com`
 *   alone, and Twilio's pages name no host for it in another region.
 * - No answer in time, or one that is not understood.
 *
 * An empty grant, which says nothing, when Twilio refuses the key: a
 * Standard key may not read keys, its own included, and a Restricted key
 * only with the permission for it. Not null: a grant kept from when the
 * key could still be read is no longer known to be true, so it goes.
 *
 * It never throws, and nothing of the secret is in what it returns.
 */
const askKeyGrant = async (
  sid: string,
  secret: string,
  region: TwilioRegion,
): Promise<string[] | null> => {
  if (region !== "us1" || !KEY_SID.test(sid) || !secret) return null;
  try {
    const res = await fetch(`https://iam.twilio.com/v1/Keys/${sid}`, {
      headers: { Authorization: basicAuth(sid, secret) },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401 || res.status === 403) return [];
    if (!res.ok) return null;
    return twilioGrantOf(sid, await res.json());
  } catch {
    // Whatever was thrown is dropped whole: it is never logged or returned.
    return null;
  }
};

/**
 * Asks Twilio again what a stored key may do, for a connection whose key's
 * permissions changed at Twilio since it was given.
 */
const readGrant = async (
  credentials: Record<string, unknown>,
): Promise<string[] | null> => {
  const { access_token: pair, region: stored } = credentials;
  if (typeof pair !== "string" || typeof stored !== "string") return null;
  const region = normalizeTwilioRegion(stored);
  const at = pair.indexOf(":");
  if (!region || at < 0) return null;
  return askKeyGrant(pair.slice(0, at), pair.slice(at + 1), region);
};

const exchangeCredentials = async (
  fields: Record<string, string>,
): Promise<OAuthExchangeResult> => {
  const sid = fields.sid?.trim() ?? "";
  const secret = fields.secret?.trim() ?? "";
  const region = normalizeTwilioRegion(fields.region ?? "");
  if (!region) {
    throw new ConnectInputError(
      'Region must be "us1", "ie1", or "au1" (where the key was created).',
    );
  }
  const isApiKey = KEY_SID.test(sid);
  if (!isApiKey && !ACCOUNT_SID.test(sid)) {
    throw new ConnectInputError(
      "The SID should be an API key SID (starts with SK) or your Account SID (starts with AC), 34 characters.",
    );
  }
  if (!secret) {
    throw new ConnectInputError(
      "The API key secret (or Auth Token) is required.",
    );
  }
  const regionTag = region.toUpperCase();

  // `Accounts/{sid}/Balance.json` resolves the account behind ANY credential:
  // Twilio accepts the key's own SID in the account slot, and Standard keys
  // may read it (unlike `/Accounts.json`, which only Main keys may). So one
  // call both proves the credential and names the account. Bounded: the
  // connect request awaits it.
  const res = await fetch(
    `https://${TWILIO_API_HOSTS[region]}/2010-04-01/Accounts/${sid}/Balance.json`,
    {
      headers: {
        Authorization: basicAuth(sid, secret),
      },
      signal: AbortSignal.timeout(5000),
    },
  ).catch(() => null);

  // Twilio answers 401 for a wrong secret, a key from another region, and a
  // Restricted key without permission for the balance alike (20003 / 70051),
  // so the message names every cause the user can check.
  if (res?.status === 401) {
    throw new Error(
      `Twilio rejected these credentials in the ${regionTag} region. Check the SID and secret, that the key was created in ${regionTag}, and that it is a Standard key (a Restricted key needs permission to read the balance).`,
    );
  }

  let accountSid = isApiKey ? undefined : sid;
  if (res?.ok) {
    accountSid = accountSidOf(await res.json().catch(() => null)) ?? accountSid;
  }

  // What the key may do, so the dashboard lists only the tools it can use.
  // Asked only of a key Twilio just accepted. A key that may not read
  // itself keeps nothing, and every tool is listed as before.
  const grant = res?.ok ? await askKeyGrant(sid, secret, region) : null;

  return {
    credentials: { access_token: `${sid}:${secret}`, region },
    scopes: grant ?? [],
    metadata: {
      // The label agents see: they need the Account SID to build every
      // `/2010-04-01/Accounts/{AccountSid}/…` path. Not a secret.
      name: accountSid ?? "Twilio",
      tags: [regionTag, ...(isApiKey ? [] : ["Auth Token"])],
    },
  };
};

export const twilio: AppDefinition = {
  id: "twilio",
  setupGuideUrl: "https://onecli.sh/docs/integrations/twilio",
  name: "Twilio",
  apiDocsUrl: "https://www.twilio.com/docs/usage/api",
  // The Twilio mark in its brand red, which reads on light and dark
  // backgrounds, so no darkIcon.
  icon: "/icons/twilio.svg",
  description:
    "SMS, WhatsApp, voice, and verification. Send and read messages, place and review calls, look up and verify phone numbers.",
  connectionMethod: {
    type: "credentials_import",
    fields: [
      {
        name: "region",
        label: "Region",
        description:
          "The Twilio region the key was created in. Keys only work in their own region; most accounts use US1.",
        placeholder: "Select a region",
        secret: false,
        options: [
          { value: "us1", label: "United States (US1)" },
          { value: "ie1", label: "Ireland (IE1)" },
          { value: "au1", label: "Australia (AU1)" },
        ],
        defaultValue: "us1",
      },
      {
        name: "sid",
        label: "API key SID",
        description:
          "In the Twilio Console, open Account → API keys & tokens and create a Standard key. Starts with SK. Your Account SID (AC…) also works, with the Auth Token below.",
        placeholder: "SKxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
        secret: false,
        helpUrl: "https://www.twilio.com/docs/iam/api-keys/keys-in-console",
        helpLabel: "How to create an API key",
      },
      {
        name: "secret",
        label: "API key secret",
        description:
          "Shown once, when the key is created. With an Account SID, paste the Auth Token instead.",
        placeholder: "<your API key secret>",
        secret: true,
      },
    ],
    exchangeCredentials,
    grant: {
      permissions: TWILIO_KEY_PERMISSIONS,
      checked: TWILIO_GRANT_CHECKED,
      read: readGrant,
      toolScopes: TWILIO_TOOL_SCOPES,
      page: "https://www.twilio.com/console/project/api-keys",
    },
  },
  labelHint: 'e.g. "production", "marketing-sms"',
};
