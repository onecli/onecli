import { apiGet, refusalMessage } from "@/lib/api/client";
import { inOrganization } from "@/lib/api/in-organization";
import { v2Post } from "@/lib/api/v2-client";
import { apiFetch } from "@/lib/api-fetch";

export interface CliConnectOrg {
  id: string;
  name: string;
}

export interface CliConnectOptions {
  organizations: CliConnectOrg[];
  /** The terminal asked to only start agent sessions (`--use-only`). */
  useOnly: boolean;
  /** The name the terminal gave its device, when it gave one. */
  deviceName?: string | null;
}

/**
 * Lists the user's organizations for the CLI connect screen, whether the
 * terminal behind `code` asked to only start agent sessions, and the name
 * it gave its device.
 */
export const getCliConnectOptions = (code?: string) =>
  apiGet<CliConnectOptions>(
    code
      ? `/v1/auth/cli/options?${new URLSearchParams({ code })}`
      : "/v1/auth/cli/options",
  );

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
 * The header for a call that names its organization. The rule is
 * `inOrganization`'s: an empty id is never sent. These screens show
 * `error.message`, so its refusal is said here as a sentence a person can
 * act on.
 */
const organizationHeader = (organizationId: string) => {
  try {
    return inOrganization(organizationId).headers;
  } catch {
    throw new Error("Pick an organization, then try again.");
  }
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
 * Confirms a CLI device sign-in for the chosen organization. The server
 * signs the person's device in there with one new device key and hands it
 * to the terminal once.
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
