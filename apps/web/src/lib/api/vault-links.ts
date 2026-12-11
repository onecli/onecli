import type { z } from "zod";
import type { accessRequestSchema } from "@onecli/api/lib/openapi/access-requests";
import type { agentSessionSchema } from "@onecli/api/lib/openapi/agent-sessions";
import type { approvalListSchema } from "@onecli/api/lib/openapi/approvals";
import type { serviceSchema } from "@onecli/api/lib/openapi/services";
import type { vaultSchema } from "@onecli/api/lib/openapi/vaults";
import type { OwnedAnswer, VaultLinkReads } from "@/lib/dashboard/vault-link";
import { inOrganization } from "./in-organization";
import { get as getMe } from "./me";
import { V2ApiError, v2Get } from "./v2-client";

/**
 * The `/v2` reads behind a short link (`/v/<vaultId>`). Each one names its
 * organization in the call, never leaving it to the URL the person happens
 * to be on: a short link's address names none.
 */

type VaultId = Pick<z.infer<typeof vaultSchema>, "id">;
type Owned = Pick<z.infer<typeof agentSessionSchema>, "id" | "vaultId"> &
  Pick<z.infer<typeof serviceSchema>, "id" | "vaultId">;
type Approvals = z.infer<typeof approvalListSchema>;
type Asked = Pick<z.infer<typeof accessRequestSchema>, "vaultId" | "sessionId">;

// `inOrganization` is called before each `try`: an empty id throws out of
// the read, and the lookup ends as not found, where a caught throw would
// read as "the API did not answer".

const me: VaultLinkReads["me"] = async () => {
  try {
    const body = await getMe();
    return {
      organizationIds: body.organizations.map((org) => org.id),
      activeOrganizationId: body.activeOrganizationId,
    };
  } catch {
    return null;
  }
};

const vault: VaultLinkReads["vault"] = async (vaultId, orgId) => {
  const scope = inOrganization(orgId);
  try {
    const body = await v2Get<VaultId>(
      `/vaults/${encodeURIComponent(vaultId)}`,
      scope,
    );
    return { status: 200, id: body.id };
  } catch (error) {
    // 0: no HTTP answer at all.
    return { status: error instanceof V2ApiError ? error.status : 0 };
  }
};

/** One session or service, or null when the API will not answer for it. */
const owned = async (
  path: string,
  orgId: string,
): Promise<OwnedAnswer | null> => {
  const scope = inOrganization(orgId);
  try {
    const body = await v2Get<Owned>(path, scope);
    return { id: body.id, vaultId: body.vaultId };
  } catch {
    return null;
  }
};

const requestSession: VaultLinkReads["requestSession"] = async (
  requestId,
  vaultId,
  orgId,
) => {
  const scope = inOrganization(orgId);
  // An access request first: what a session asked for. Its vault must be
  // the link's, or the link names nothing.
  try {
    const asked = await v2Get<Asked>(
      `/access-requests/${encodeURIComponent(requestId)}`,
      scope,
    );
    return asked.vaultId === vaultId ? asked.sessionId : null;
  } catch (error) {
    // 404: not an access request. It may be a call the gateway holds,
    // below. Anything else (a 500, no answer) says nothing about what the
    // id is: it is thrown, and the link ends as not found, where passing
    // on would open the Overview of a real request with nothing said.
    if (!(error instanceof V2ApiError) || error.status !== 404) throw error;
  }
  try {
    const { data } = await v2Get<Approvals>(
      `/approvals?${new URLSearchParams({ vault: vaultId })}`,
      scope,
    );
    return data.find((row) => row.id === requestId)?.sessionId ?? null;
  } catch {
    return null;
  }
};

export const vaultLinkReads: VaultLinkReads = {
  me,
  vault,
  session: (id, orgId) =>
    owned(`/agent-sessions/${encodeURIComponent(id)}`, orgId),
  service: (id, orgId) => owned(`/services/${encodeURIComponent(id)}`, orgId),
  requestSession,
};
