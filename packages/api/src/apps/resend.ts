import { asRecord } from "../lib/connection-display";
import type { AppDefinition } from "./types";

/** In a grant: Resend was asked what the key may do, and answered. */
const RESEND_GRANT_CHECKED = "resend:checked";
/** In a grant: the key has Full access. Without it, it only sends. */
const RESEND_FULL_ACCESS = "resend:full_access";

/** Resend's answer to the list of domains, or null when there was none. */
type DomainsAnswer = { status: number; body: unknown } | null;

/**
 * Asks Resend for the first of the key's domains, once. Bounded, and never
 * thrown out of: a connect and a refresh both wait on it. Only Resend's
 * own host is ever sent the key.
 */
const askDomains = async (key: string): Promise<DomainsAnswer> => {
  try {
    const res = await fetch("https://api.resend.com/domains?limit=1", {
      // Resend refuses a call that names no caller.
      headers: { Authorization: `Bearer ${key}`, "User-Agent": "onecli" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return null;
  }
};

/**
 * What the answer says the key may do. Resend has no call that names a
 * key's permission, but says how each kind is answered: a Full access key
 * "can call every endpoint", and a Sending access key that calls anything
 * but a send gets "a `401` `restricted_api_key` error". Listing domains is
 * not a send, so its answer tells the two apart. Null for every other
 * answer (a key that is not active is a 403 under the same name), and when
 * Resend was not reached.
 */
const grantOf = (answer: DomainsAnswer): string[] | null => {
  const body = asRecord(answer?.body);
  if (!answer || !body) return null;
  // A list of domains, as Resend documents it: anything else on a 200 is
  // not Resend's answer.
  if (answer.status === 200)
    return Array.isArray(body.data)
      ? [RESEND_GRANT_CHECKED, RESEND_FULL_ACCESS]
      : null;
  return answer.status === 401 && body.name === "restricted_api_key"
    ? [RESEND_GRANT_CHECKED]
    : null;
};

/** Asks again what a stored key may do (`grantOf`). */
const readGrant = async (
  credentials: Record<string, unknown>,
): Promise<string[] | null> => {
  const key = credentials.access_token;
  if (typeof key !== "string" || !key) return null;
  return grantOf(await askDomains(key));
};

/**
 * A key as it connects: its first domain for a name, and what it may do,
 * from the one call. Never refuses a key: Resend not answering is no
 * reason to.
 */
const resolveConnect = async (fields: Record<string, string>) => {
  const answer = await askDomains(fields.apiKey?.trim() ?? "");
  const domains = answer?.status === 200 ? asRecord(answer.body)?.data : null;
  const name = Array.isArray(domains) ? asRecord(domains[0])?.name : null;
  return {
    metadata:
      typeof name === "string" && name ? { name, username: name } : null,
    grant: grantOf(answer),
  };
};

export const resend: AppDefinition = {
  id: "resend",
  setupGuideUrl: "https://onecli.sh/docs/integrations/resend",
  name: "Resend",
  apiDocsUrl: "https://resend.com/docs/api-reference/introduction",
  icon: "/icons/resend.svg",
  darkIcon: "/icons/resend-light.svg",
  description: "Send transactional and marketing emails.",
  connectionMethod: {
    type: "api_key",
    fields: [
      {
        name: "apiKey",
        label: "API Key",
        description: "Your Resend API key. Find it at resend.com/api-keys",
        placeholder: "re_...",
      },
    ],
    resolveConnect,
    // A key has one of two permissions at Resend. Every key sends, so only
    // Full access can be lacking.
    grant: {
      permissions: [
        {
          scope: RESEND_FULL_ACCESS,
          name: "Full access",
          description: "Read sent emails and manage the account",
          access: "write",
        },
      ],
      checked: RESEND_GRANT_CHECKED,
      read: readGrant,
      // A sending key "can call only" the sends, and every key can.
      toolScopes: {
        read: [RESEND_FULL_ACCESS],
        tools: {
          send_email: [RESEND_GRANT_CHECKED],
          create_batch: [RESEND_GRANT_CHECKED],
        },
      },
      page: "https://resend.com/api-keys",
      permissionsAreAll: true,
    },
  },
  labelHint: 'e.g. "transactional", "marketing"',
};
