import {
  appConnectPath,
  type AgentConnectRequest,
} from "@/lib/agent-connect-link";
import {
  connectedAgentPath,
  vaultPath,
  WORKSPACE_PATH_RE,
  type VaultTab,
} from "@/lib/navigation";

/**
 * The old `/w/<workspaceId>/...` URLs, mapped onto the 3.0 screens. A
 * workspace became a vault with the
 * same id, but a `/w/` link does not name its organization, so the lookup
 * below asks `/v2` for it, in the browser, with the person's own session.
 *
 * Switched on: `OldWorkspaceLink` draws this, mounted by the catch-all
 * page under `/w/<id>`.
 *
 * Everything here is pure: the caller passes the `/v2` reads in. An id
 * read from the URL is only ever a question put to the API. The address a
 * link goes to is built from the ids the API answered with.
 */

/** A path segment as the person typed it, or null when it does not decode. */
const decoded = (segment: string): string | null => {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
};

/** The old sections that became a tab of the vault. */
const TAB_FOR_SECTION: Readonly<Record<string, VaultTab>> = {
  agents: "agents",
  connections: "items",
  activity: "activity",
};

/** What an old link asks for. The ids are the URL's, so they are untrusted. */
export interface OldWorkspaceLink {
  askedVaultId: string;
  /** The tab the old section became. Undefined: the vault's first tab. */
  tab: VaultTab | undefined;
  /** Set for `/w/<id>/agents/<agentId>/**`. */
  askedAgentId: string | null;
}

/**
 * Reads an old `/w/<id>/...` path. Null when `pathname` is not one, or its
 * vault id does not decode.
 *
 * - `/w/<id>`, `/overview`, `/settings/**` and anything unknown: the vault.
 * - `/agents`: the vault's Agents tab. `/agents/<agentId>/**`: the agent.
 * - `/connections/**`: the Items tab. `/activity`: the Activity tab.
 */
export const readOldWorkspaceLink = (
  pathname: string,
): OldWorkspaceLink | null => {
  const raw = pathname.match(WORKSPACE_PATH_RE)?.[1];
  const askedVaultId = raw === undefined ? null : decoded(raw);
  if (askedVaultId === null) return null;
  const [, , , section = "", rawSub = ""] = pathname.split("/");
  return {
    askedVaultId,
    tab: TAB_FOR_SECTION[section],
    askedAgentId:
      section === "agents" && rawSub !== "" ? decoded(rawSub) : null,
  };
};

/** Whether `pathname` is an old workspace URL at all. */
export const isOldWorkspacePath = (pathname: string): boolean =>
  WORKSPACE_PATH_RE.test(pathname);

/** One `/v2` answer: the status, and the ids of the body on a 200. */
export interface VaultAnswer {
  status: number;
  /** The vault's id as the API returned it. */
  id?: string;
}
export interface AgentAnswer {
  status: number;
  /** The agent's id and its vault's, as the API returned them. */
  id?: string;
  vaultId?: string;
}

/** The `/v2` reads the lookup needs, sent with the person's session. */
export interface OldLinkReads {
  /** `GET /v2/me`: the ids of the person's organizations, the active one
   *  named. Null when the call was refused or failed. */
  me: () => Promise<{
    organizationIds: readonly string[];
    activeOrganizationId: string | null;
  } | null>;
  /** `GET /v2/vaults/{id}`, scoped to one organization. */
  vault: (vaultId: string, orgId: string) => Promise<VaultAnswer>;
  /** `GET /v2/agents/{id}`, scoped to one organization. */
  agent: (agentId: string, orgId: string) => Promise<AgentAnswer>;
  /** Whether `GET /v2/apps`, in one organization, lists the app. False
   *  when it does not, or the read failed. */
  isApp: (appId: string, orgId: string) => Promise<boolean>;
}

export type VaultLookup =
  /** `orgId` is one of the person's own. `vaultId` is the API's. */
  | { kind: "found"; orgId: string; vaultId: string }
  /** No organization of the person answered for the vault. */
  | { kind: "not_found" }
  /** A read failed. Nothing is known, and nothing was retried. */
  | { kind: "failed" };

/**
 * Which of the person's organizations holds the vault. `/v2` decides: a
 * vault the person cannot use answers 404 in every organization, the same
 * as one that does not exist.
 *
 * At most one read per organization of the person, the active one first.
 * A read that fails or answers anything but 200, 403 or 404 ends the
 * lookup at once: no retry and no further read.
 */
export const findVaultOrganization = async (
  askedVaultId: string,
  reads: Pick<OldLinkReads, "me" | "vault">,
): Promise<VaultLookup> => {
  try {
    const me = await reads.me();
    if (me === null) return { kind: "failed" };
    const ordered = [
      ...new Set([me.activeOrganizationId, ...me.organizationIds]),
    ].filter(
      (id): id is string => id !== null && me.organizationIds.includes(id),
    );
    for (const orgId of ordered) {
      const answer = await reads.vault(askedVaultId, orgId);
      if (answer.status === 200) {
        // A 200 with no id is not an answer this code can build a link from.
        if (answer.id === undefined) return { kind: "failed" };
        return { kind: "found", orgId, vaultId: answer.id };
      }
      if (answer.status !== 403 && answer.status !== 404)
        return { kind: "failed" };
    }
    return { kind: "not_found" };
  } catch {
    return { kind: "failed" };
  }
};

export type OldLinkTarget =
  /** A path on this site, from `lib/navigation`'s builders. */
  | { kind: "go"; href: string }
  /** Nothing to show. A vault that is missing, one in another
   *  organization and a failed lookup all look the same. */
  | { kind: "not_found" };

/**
 * Where an old `/w/` link goes. Null when `pathname` is not a `/w/` path,
 * so the caller leaves it alone.
 *
 * The address is built from the organization `/v2/me` listed, the vault id
 * `/v2/vaults/{id}` returned and the agent id `/v2/agents/{id}` returned.
 * An agent that is not found, or that sits in another vault, lands on the
 * vault's Agents tab instead.
 *
 * An agent's connect link (`connect`, read from its query) goes to the
 * app's full-page connect in that vault, when `/v2/apps` lists the app.
 * A service that is not an app (`onecli request openai`) lands on the
 * vault, where a person adds its key.
 */
export const resolveOldWorkspaceLink = async (
  pathname: string,
  reads: OldLinkReads,
  connect: AgentConnectRequest | null = null,
): Promise<OldLinkTarget | null> => {
  if (!isOldWorkspacePath(pathname)) return null;
  const link = readOldWorkspaceLink(pathname);
  if (link === null) return { kind: "not_found" };
  const lookup = await findVaultOrganization(link.askedVaultId, reads);
  if (lookup.kind !== "found") return { kind: "not_found" };
  const { orgId, vaultId } = lookup;

  if (connect !== null) {
    const isApp = await reads.isApp(connect.app, orgId).catch(() => false);
    return {
      kind: "go",
      href: isApp
        ? appConnectPath(orgId, vaultId, connect)
        : vaultPath(orgId, vaultId),
    };
  }

  if (link.askedAgentId !== null) {
    const agent = await reads
      .agent(link.askedAgentId, orgId)
      .catch((): AgentAnswer => ({ status: 0 }));
    if (
      agent.status === 200 &&
      agent.id !== undefined &&
      agent.vaultId === vaultId
    ) {
      return { kind: "go", href: connectedAgentPath(orgId, agent.id) };
    }
    return { kind: "go", href: vaultPath(orgId, vaultId, "agents") };
  }
  return { kind: "go", href: vaultPath(orgId, vaultId, link.tab) };
};
