import { asRecord } from "../lib/connection-display";
import {
  CLOUDFLARE_GRANT_CHECKED,
  CLOUDFLARE_INCLUDES,
  CLOUDFLARE_PERMISSIONS,
  CLOUDFLARE_TOOL_SCOPES,
  cloudflareGrantOf,
} from "./cloudflare-grant";
import type { AppDefinition } from "./types";

const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

/** A token's id, as Cloudflare gives it: put in an address only as this. */
const TOKEN_ID = /^[0-9a-f]{32}$/i;

/** The `result` of one of Cloudflare's answers, or null when it has none:
 *  no answer in time, a refusal, or an answer that is not Cloudflare's. */
const resultOf = async (
  path: string,
  token: string,
): Promise<Record<string, unknown> | null> => {
  const res = await fetch(`${CLOUDFLARE_API}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return null;
  const body = asRecord(await res.json());
  return body?.success === true ? asRecord(body.result) : null;
};

/**
 * The permission groups the token's policies allow, or null when the
 * answer does not say for sure. A policy that denies takes nothing away
 * here: it is for some resources, and the token still holds the group for
 * the others.
 */
const allowedGroups = (policies: unknown): string[] | null => {
  if (!Array.isArray(policies) || policies.length === 0) return null;
  const groups: string[] = [];
  for (const entry of policies) {
    const policy = asRecord(entry);
    if (!policy) return null;
    if (policy.effect === "deny") continue;
    if (policy.effect !== "allow") return null;
    if (!Array.isArray(policy.permission_groups)) return null;
    for (const group of policy.permission_groups) {
      // Cloudflare may leave a group's name out. A group that is not
      // named could be any of them.
      const name = asRecord(group)?.name;
      if (typeof name !== "string") return null;
      groups.push(name);
    }
  }
  return groups;
};

/**
 * Asks Cloudflare what a token may do: who it is (any token may ask), then
 * its own details, which name the permission groups of its policies. Null
 * when Cloudflare does not say: it cannot be reached, the token is not
 * active, it may not read tokens (it needs API Tokens Read for that), or it
 * belongs to an account and not to a person (Cloudflare answers for those
 * under the account's id, which is not known here).
 */
const readGrant = async (
  credentials: Record<string, unknown>,
): Promise<string[] | null> => {
  try {
    const stored = credentials.access_token ?? credentials.apiToken;
    const token = typeof stored === "string" ? stored.trim() : "";
    if (!token) return null;
    const who = await resultOf("/user/tokens/verify", token);
    if (who?.status !== "active") return null;
    const id = who.id;
    if (typeof id !== "string" || !TOKEN_ID.test(id)) return null;
    const details = await resultOf(`/user/tokens/${id}`, token);
    // The details of another token would say nothing of this one.
    if (!details || details.id !== id) return null;
    const groups = allowedGroups(details.policies);
    return groups === null ? null : cloudflareGrantOf(groups);
  } catch {
    return null;
  }
};

export const cloudflare: AppDefinition = {
  id: "cloudflare",
  setupGuideUrl: "https://onecli.sh/docs/integrations/cloudflare",
  name: "Cloudflare",
  apiDocsUrl: "https://developers.cloudflare.com/api/",
  icon: "/icons/cloudflare.svg",
  darkIcon: "/icons/cloudflare-light.svg",
  description:
    "Deploy Workers, manage DNS, KV, D1, Pages, and other Cloudflare services.",
  connectionMethod: {
    type: "api_key",
    fields: [
      {
        name: "apiToken",
        label: "API Token",
        description:
          "Your Cloudflare API token. Create one at dash.cloudflare.com/profile/api-tokens",
        placeholder: "cfut_...",
      },
    ],
    resolveMetadata: async (fields) => {
      try {
        const res = await fetch("https://api.cloudflare.com/client/v4/user", {
          headers: { Authorization: `Bearer ${fields.apiToken}` },
        });
        if (res.ok) {
          const { result } = (await res.json()) as {
            result?: {
              email?: string;
              first_name?: string;
              last_name?: string;
            };
          };
          if (result?.email) {
            const name = [result.first_name, result.last_name]
              .filter(Boolean)
              .join(" ");
            return {
              email: result.email,
              username: result.email,
              name: name || result.email,
            };
          }
        }
      } catch {
        // Non-fatal
      }
      return null;
    },
    grant: {
      permissions: CLOUDFLARE_PERMISSIONS,
      checked: CLOUDFLARE_GRANT_CHECKED,
      read: readGrant,
      toolScopes: CLOUDFLARE_TOOL_SCOPES,
      // A person's own tokens, the only kind that is read: a token an
      // account owns says nothing of itself.
      page: "https://dash.cloudflare.com/profile/api-tokens",
      includes: CLOUDFLARE_INCLUDES,
    },
  },
  labelHint: 'e.g. "main-zone", "staging"',
};
