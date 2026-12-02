import { bearerAuth } from "@private/browser-auth";
import { getAuthToken, getWorkspaceId } from "@/lib/api-fetch";
import type { GatewayFetchOptions } from "@/lib/gateway-auth-types";

export type { GatewayFetchOptions };

/**
 * Auth options for browser → gateway HTTP API calls.
 *
 * A bearer-auth build sends the sign-in's ID token as a Bearer header and
 * the active workspace as `X-Workspace-Id` (read from the `/w/<id>/` URL).
 * That build is multi-workspace, so
 * the gateway requires the workspace explicitly and never falls back to a
 * default (see the gateway's `AuthUser` extractor). No cookies needed.
 *
 * Otherwise the call rides the session cookie (`credentials: "include"`).
 *
 * `vaultId` names the vault the call is about, for a page whose URL holds
 * no `/w/<id>/` part. Given, it is the workspace sent, whatever the URL
 * says. Left out, the workspace is read from the URL.
 */
export const getGatewayFetchOptions = async (
  vaultId?: string,
): Promise<GatewayFetchOptions> => {
  const workspaceId = vaultId || getWorkspaceId();

  if (!bearerAuth) {
    // The session cookie authenticates the user, but without an explicit
    // workspace the gateway falls back to the user's default (oldest)
    // workspace, so approvals and vault state in any OTHER workspace would
    // be invisible from its own pages. Send the active workspace from the
    // `/w/<id>/` URL; the gateway validates membership on the header.
    return {
      headers: workspaceId ? { "X-Workspace-Id": workspaceId } : {},
      credentials: "include",
    };
  }

  const headers: Record<string, string> = {};

  const token = await getAuthToken();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  if (workspaceId) {
    headers["X-Workspace-Id"] = workspaceId;
  }

  return { headers };
};
