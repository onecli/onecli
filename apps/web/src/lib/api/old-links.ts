import type { z } from "zod";
import type { agentSchema } from "@onecli/api/lib/openapi/agents";
import type { appSchema } from "@onecli/api/lib/openapi/apps";
import type { vaultSchema } from "@onecli/api/lib/openapi/vaults";
import type {
  AgentAnswer,
  OldLinkReads,
  VaultAnswer,
} from "@/lib/dashboard/old-workspace-redirect";
import { get as getMe } from "./me";
import { V2ApiError, v2Get, v2Page } from "./v2-client";

/**
 * The `/v2` reads behind an old `/w/` link (`OldWorkspaceLink`). Each one
 * names its organization in the call, never leaving it to the URL the
 * person happens to be on.
 */

type VaultId = Pick<z.infer<typeof vaultSchema>, "id">;
type AgentIds = Pick<z.infer<typeof agentSchema>, "id" | "vaultId">;
type AppId = Pick<z.infer<typeof appSchema>, "id">;

/**
 * Scopes one call to `orgId`. `apiFetch` adds the URL's workspace as
 * `X-Workspace-Id`, and the API reads a workspace header before an
 * organization header, so on a `/w/` URL the workspace would win. An empty
 * value reads as "no workspace" there.
 */
const inOrganization = (orgId: string): RequestInit => ({
  headers: { "X-Organization-Id": orgId, "X-Workspace-Id": "" },
});

/**
 * An empty id is never sent: the API reads a missing organization as the
 * person's active one, so the read would answer for an organization the
 * lookup did not name. It throws, and the lookup ends as failed.
 */
const requireOrganization = (orgId: string) => {
  if (orgId.trim() === "") throw new Error("No organization to ask in.");
};

/** The status of a refused call. 0: no HTTP answer at all. */
const refusedStatus = (error: unknown): number =>
  error instanceof V2ApiError ? error.status : 0;

const vault = async (vaultId: string, orgId: string): Promise<VaultAnswer> => {
  requireOrganization(orgId);
  try {
    const body = await v2Get<VaultId>(
      `/vaults/${encodeURIComponent(vaultId)}`,
      inOrganization(orgId),
    );
    return { status: 200, id: body.id };
  } catch (error) {
    return { status: refusedStatus(error) };
  }
};

const agent = async (agentId: string, orgId: string): Promise<AgentAnswer> => {
  requireOrganization(orgId);
  try {
    const body = await v2Get<AgentIds>(
      `/agents/${encodeURIComponent(agentId)}`,
      inOrganization(orgId),
    );
    return { status: 200, id: body.id, vaultId: body.vaultId };
  } catch (error) {
    return { status: refusedStatus(error) };
  }
};

const me: OldLinkReads["me"] = async () => {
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

/** The app list is one short page (`nextCursor` is always null). */
const isApp = async (appId: string, orgId: string): Promise<boolean> => {
  requireOrganization(orgId);
  try {
    const { data } = await v2Page<AppId>("/apps", {}, inOrganization(orgId));
    return data.some((app) => app.id === appId);
  } catch {
    return false;
  }
};

export const oldLinkReads: OldLinkReads = { me, vault, agent, isApp };
