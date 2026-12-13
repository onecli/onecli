import { bearerAuth } from "@private/browser-auth";
import { getAuthToken } from "@/lib/api-fetch";
import type { GatewayFetchOptions } from "@/lib/gateway-auth-types";

export type { GatewayFetchOptions };

/**
 * Auth options for browser → gateway HTTP API calls.
 *
 * A bearer-auth build sends the sign-in's ID token as a Bearer header and
 * the vault the call is about as `X-Workspace-Id`.
 * That build is multi-workspace, so
 * the gateway requires the workspace explicitly and never falls back to a
 * default (see the gateway's `AuthUser` extractor). No cookies needed.
 *
 * Otherwise the call rides the session cookie (`credentials: "include"`).
 *
 * `vaultId` names the vault the call is about: it is the workspace sent.
 * Left out, none is sent.
 */
export const getGatewayFetchOptions = async (
  vaultId?: string,
): Promise<GatewayFetchOptions> => {
  if (!bearerAuth) {
    // The session cookie authenticates the user, but without an explicit
    // workspace the gateway falls back to the user's default (oldest)
    // workspace, so approvals and vault state in any OTHER workspace would
    // be invisible from its own pages. Send the vault the call is about;
    // the gateway validates membership on the header.
    return {
      headers: vaultId ? { "X-Workspace-Id": vaultId } : {},
      credentials: "include",
    };
  }

  const headers: Record<string, string> = {};

  const token = await getAuthToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  if (vaultId) {
    headers["X-Workspace-Id"] = vaultId;
  }

  return { headers };
};
