import type { AgentSignup } from "@onecli/api/lib/openapi/agent-signups";
import { V2ApiError, v2Page, v2Post, type V2Page } from "./v2-client";
import type { Vault } from "./v2-vaults";

export type { AgentSignup };

/**
 * The person's side of `/v2/agent-signups`: look a code up, then approve or
 * deny. The page that calls these has no organization in its URL, so each
 * call names the organization the person picked.
 *
 * The code always travels in the body. It is never put in a path or a
 * query, so it is in no address bar, history or access log.
 */

const inOrganization = (organizationId: string) => ({
  headers: { "X-Organization-Id": organizationId },
});

/** The most vaults one page of the API holds. */
export const SIGNUP_VAULTS_LIMIT = 100;

export const verify = (
  userCode: string,
  organizationId: string,
): Promise<AgentSignup> =>
  v2Post<AgentSignup>(
    "/agent-signups/verify",
    { userCode },
    inOrganization(organizationId),
  );

export const approve = (
  id: string,
  userCode: string,
  vaultId: string,
  organizationId: string,
): Promise<AgentSignup> =>
  v2Post<AgentSignup>(
    `/agent-signups/${encodeURIComponent(id)}/approve`,
    { userCode, vaultId },
    inOrganization(organizationId),
  );

export const deny = (
  id: string,
  userCode: string,
  organizationId: string,
): Promise<AgentSignup> =>
  v2Post<AgentSignup>(
    `/agent-signups/${encodeURIComponent(id)}/deny`,
    { userCode },
    inOrganization(organizationId),
  );

/** The vaults the person can use in one organization, to pick from. */
export const vaults = (organizationId: string): Promise<V2Page<Vault>> =>
  v2Page<Vault>(
    "/vaults",
    { limit: String(SIGNUP_VAULTS_LIMIT) },
    inOrganization(organizationId),
  );

/**
 * The person's own personal vault in one organization, or `null` when they
 * have none there (people from before personal vaults have none).
 */
export const personalVault = async (
  organizationId: string,
): Promise<Vault | null> =>
  (
    await v2Page<Vault>(
      "/vaults",
      { personal: "true", limit: "1" },
      inOrganization(organizationId),
    )
  ).data[0] ?? null;

/** What to show for a refused call: the API's own words when it sent any. */
export const refusalText = (error: unknown): string =>
  error instanceof V2ApiError && error.code !== null
    ? error.message
    : "Something went wrong. Try again.";
