import { apiGet, refusalMessage } from "@/lib/api/client";
import { v2Post } from "@/lib/api/v2-client";
import { apiFetch } from "@/lib/api-fetch";

export interface CliConnectWorkspace {
  id: string;
  name: string | null;
}

export interface CliConnectOrg {
  id: string;
  name: string;
  workspaces: CliConnectWorkspace[];
}

export interface CliConnectOptions {
  organizations: CliConnectOrg[];
}

/** Lists the user's organizations for the CLI connect screen. */
export const getCliConnectOptions = () =>
  apiGet<CliConnectOptions>("/v1/auth/cli/options");

/** A refusal the confirm screen acts on: confirm it's you, then retry. */
export class ReauthenticationRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReauthenticationRequiredError";
  }
}

const refusalCode = (body: unknown): string | null => {
  if (typeof body !== "object" || body === null || !("error" in body)) {
    return null;
  }
  const error = body.error;
  if (typeof error !== "object" || error === null) return null;
  return "code" in error && typeof error.code === "string" ? error.code : null;
};

/** The refusal of a raw `apiFetch` call, as an Error a person can read. */
const refusalError = async (res: Response, fallback: string) => {
  const body: unknown = await res.json().catch(() => null);
  const message = refusalMessage(body) ?? fallback;
  return refusalCode(body) === "reauthentication_required"
    ? new ReauthenticationRequiredError(message)
    : new Error(message);
};

/**
 * The header for a call that names its organization. An empty id is never
 * sent: the API reads a missing organization as the person's active one, so
 * the call would land in an organization they did not pick. The screens
 * show `error.message`, so it is a sentence.
 */
const organizationHeader = (organizationId: string) => {
  if (organizationId.trim() === "") {
    throw new Error("Pick an organization, then try again.");
  }
  return { "X-Organization-Id": organizationId };
};

/**
 * What Confirm answers. `firstRunVaultId` is the vault a brand-new account
 * starts in: only an account made during this sign-in has one, and its
 * browser goes on to that vault's first-run steps. Null for everyone else.
 */
export interface CliConfirmation {
  firstRunVaultId: string | null;
}

/** The answer's first-run vault, or null for anything but a non-empty id. */
const firstRunVaultOf = (body: unknown): string | null =>
  typeof body === "object" &&
  body !== null &&
  "firstRunVaultId" in body &&
  typeof body.firstRunVaultId === "string" &&
  body.firstRunVaultId !== ""
    ? body.firstRunVaultId
    : null;

/**
 * Confirms a CLI device-auth session for the chosen organization. The server
 * makes a new key for the person there and hands it to the terminal once.
 * Sends the organization via `X-Organization-Id` (the page has no scope in
 * its URL). Uses raw `apiFetch` because it needs that header; the refusal
 * parse is the typed client's own (`refusalMessage`), so a body that is not
 * the envelope falls back to this file's sentence instead of throwing.
 */
export const confirmCliSession = async (
  code: string,
  organizationId: string,
): Promise<CliConfirmation> => {
  const headers = organizationHeader(organizationId);
  const res = await apiFetch("/v1/auth/cli/confirm", {
    method: "POST",
    body: JSON.stringify({ code }),
    headers,
  });
  if (!res.ok) throw await refusalError(res, "Failed to confirm");
  // The terminal is connected by now: an answer that does not read only
  // means no first-run page.
  const body: unknown = await res.json().catch(() => null);
  return { firstRunVaultId: firstRunVaultOf(body) };
};

/**
 * "Confirm it's you": checks the person's password again, so for 10
 * minutes this session may make a key. A `/v2` call, so a refusal is a
 * `V2ApiError`: read it with `confirmProblem`.
 */
export const confirmIdentity = async (
  organizationId: string,
  password: string,
): Promise<void> =>
  v2Post<void>(
    "/session/confirmation",
    { password },
    { headers: organizationHeader(organizationId) },
  );
