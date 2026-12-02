import { bearerAuth, pinnedOrigins } from "@private/browser-auth";
import { apiOrigin } from "@onecli/api/lib/public-origins";
import { committedApiScope } from "@/lib/api/api-scope";

/**
 * Every edition serves /v1 from the dedicated api-server origin. Cloud
 * authenticates with the hosted sign-in's bearer token against the baked origin;
 * self-host rides the session cookie cross-port (cookies are per-host, not
 * per-port — the same proven posture as the dashboard→gateway calls) against
 * the runtime origin injected by the root layout, since prebuilt images
 * cannot bake a deployment's URL.
 */
export const API_ORIGIN = pinnedOrigins
  ? apiOrigin()
  : (typeof window !== "undefined" &&
      ((window as unknown as Record<string, unknown>).__API_URL__ as string)) ||
    apiOrigin();

export const getAuthToken = async (): Promise<string | undefined> => {
  // Cookie auth unless the build signs calls with a bearer token. The dynamic
  // import keeps that sign-in chunk out of cookie-auth bundles.
  if (!bearerAuth) return undefined;
  const { getSessionToken } = await import("@private/session-token");
  return getSessionToken();
};

/** The `/w/<id>` workspace of the screen on display (`committedApiScope`). */
export const getWorkspaceId = (): string | undefined =>
  committedApiScope().workspaceId;

/** The organization of the screen on display (`committedApiScope`). */
export const getOrganizationId = (): string | undefined =>
  committedApiScope().organizationId;

export const apiFetch = async (
  path: string,
  options?: RequestInit,
): Promise<Response> => {
  const token = await getAuthToken();
  const workspaceId = getWorkspaceId();
  const organizationId = getOrganizationId();

  return fetch(`${API_ORIGIN}${path}`, {
    ...options,
    // Self-host: the API lives on another port of the same host, so the
    // session cookie must be sent explicitly (the api-server allows this
    // origin — it is one of the deployment's own). Cloud uses the bearer
    // token instead.
    ...(bearerAuth ? null : { credentials: "include" as const }),
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(workspaceId ? { "X-Workspace-Id": workspaceId } : {}),
      ...(organizationId ? { "X-Organization-Id": organizationId } : {}),
      ...(options?.headers as Record<string, string> | undefined),
    },
  });
};

/**
 * The binary sibling of `apiFetch` — same origin, auth, tenancy headers and
 * cookie/bearer split, WITHOUT the forced JSON Content-Type: `apiFetch`
 * spreads caller headers over its own, so a caller can only override (never
 * delete) `Content-Type`, and a raw upload's type must be the file's own.
 */
export const apiUpload = async (
  path: string,
  body: Blob,
  options: {
    contentType?: string;
    /** Spread last, so a call can name its own scope (an organization's
     *  logo names the organization it changes). */
    headers?: Record<string, string>;
  },
): Promise<Response> => {
  const token = await getAuthToken();
  const workspaceId = getWorkspaceId();
  const organizationId = getOrganizationId();

  return fetch(`${API_ORIGIN}${path}`, {
    // PUT replaces THE resource at the path (an agent's one avatar, an
    // organization's one logo).
    method: "PUT",
    body,
    ...(bearerAuth ? null : { credentials: "include" as const }),
    headers: {
      "Content-Type": options.contentType || "application/octet-stream",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(workspaceId ? { "X-Workspace-Id": workspaceId } : {}),
      ...(organizationId ? { "X-Organization-Id": organizationId } : {}),
      ...options.headers,
    },
  });
};
