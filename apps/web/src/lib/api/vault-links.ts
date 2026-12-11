import type { z } from "zod";
import type { agentSessionSchema } from "@onecli/api/lib/openapi/agent-sessions";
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

export const vaultLinkReads: VaultLinkReads = {
  me,
  vault,
  session: (id, orgId) =>
    owned(`/agent-sessions/${encodeURIComponent(id)}`, orgId),
  service: (id, orgId) => owned(`/services/${encodeURIComponent(id)}`, orgId),
};
