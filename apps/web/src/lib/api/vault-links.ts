import type { z } from "zod";
import type { agentSessionSchema } from "@onecli/api/lib/openapi/agent-sessions";
import type { serviceSchema } from "@onecli/api/lib/openapi/services";
import type { vaultSchema } from "@onecli/api/lib/openapi/vaults";
import type { OwnedAnswer, VaultLinkReads } from "@/lib/dashboard/vault-link";
import { inOrganization } from "./in-organization";
import { get as getMe } from "./me";
import { readInOrganization } from "./read-in-organization";
import { V2ApiError, v2Get } from "./v2-client";

/**
 * The `/v2` reads behind a short link (`/v/<vaultId>`). Each one names its
 * organization in the call, never leaving it to the URL the person happens
 * to be on: a short link's address names none.
 */

type VaultNamed = Pick<z.infer<typeof vaultSchema>, "id" | "name">;
type Session = Pick<z.infer<typeof agentSessionSchema>, "id" | "vaultId">;
type Service = Pick<z.infer<typeof serviceSchema>, "id" | "vaultId" | "app">;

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
  // Before the `try`, for the reason `readInOrganization` gives.
  const scope = inOrganization(orgId);
  try {
    const body = await v2Get<VaultNamed>(
      `/vaults/${encodeURIComponent(vaultId)}`,
      scope,
    );
    return { status: 200, id: body.id, name: body.name };
  } catch (error) {
    // 0: no HTTP answer at all.
    return { status: error instanceof V2ApiError ? error.status : 0 };
  }
};

export const vaultLinkReads: VaultLinkReads = {
  me,
  vault,
  session: async (id, orgId): Promise<OwnedAnswer | null> => {
    const body = await readInOrganization<Session>(
      `/agent-sessions/${encodeURIComponent(id)}`,
      orgId,
    );
    return body && { id: body.id, vaultId: body.vaultId };
  },
  service: async (id, orgId): Promise<OwnedAnswer | null> => {
    const body = await readInOrganization<Service>(
      `/services/${encodeURIComponent(id)}`,
      orgId,
    );
    return body && { id: body.id, vaultId: body.vaultId, app: body.app };
  },
};
