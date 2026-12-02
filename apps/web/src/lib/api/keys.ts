import type { ApiScope } from "./api-scope";
import type { PageScope } from "./scope";

/**
 * The query keys of one scope: the organization (and old workspace) the
 * page being drawn names. Hooks take them from `useQueryKeys()`, which reads
 * the router's pathname, never `window.location`: an address read while a
 * navigation renders is still the previous page's, and its organization's
 * cached answers would be shown in the next one. Every key that depends on
 * the organization carries it, so two organizations never share an entry.
 */
export const queryKeysFor = (apiScope: ApiScope) => {
  /** The organization and workspace of the page, for the `/v1` keys. */
  const scope = () =>
    [
      apiScope.organizationId ?? "default",
      apiScope.workspaceId ?? "default",
    ] as const;

  /**
   * The `/v2` keys' scope. `/v2` screens live under `/o/<id>` URLs, so this
   * is the URL's organization. Off an org URL (a `/w/<id>` page) the
   * server resolves the organization from `X-Workspace-Id`, which the client
   * cannot see. There the workspace stands in, so two workspaces in two
   * organizations never share a key (and serve each other's answer).
   */
  const orgScope = () => {
    if (apiScope.organizationId) return apiScope.organizationId;
    return apiScope.workspaceId
      ? `workspace:${apiScope.workspaceId}`
      : "default";
  };

  const queryKeys = {
    /** The `/v1` scope pair (organization, workspace) on its own, for keys
     *  kept beside the code that reads them. */
    scope,
    agents: {
      // The namespace root — the ONE key that sweeps both the URL-scoped keys
      // below AND the deliberately unscoped for-workspace keys (the sidebar's
      // rows). Mutations that change agent facts chrome renders (rows, names,
      // avatars) invalidate this; all() misses for-workspace.
      root: () => ["agents"] as const,
      all: () => [...queryKeys.agents.root(), ...scope()] as const,
      list: () => [...queryKeys.agents.all(), "list"] as const,
      detail: (agentId: string) =>
        [...queryKeys.agents.all(), "detail", agentId] as const,
      // Explicitly-targeted workspace (the org-level picker, the sidebar) —
      // keyed by that workspace, deliberately outside the URL-derived scope()
      // prefix. Under root(), so the namespace sweep still reaches it.
      forWorkspace: (workspaceId: string) =>
        [...queryKeys.agents.root(), "for-workspace", workspaceId] as const,
    },
    secrets: {
      all: () => ["secrets", ...scope()] as const,
      list: () => [...queryKeys.secrets.all(), "list"] as const,
    },
    policy: {
      all: () => ["policy", ...scope()] as const,
      rules: (pageScope: PageScope = "workspace") =>
        [...queryKeys.policy.all(), "rules", pageScope] as const,
      default: (pageScope: PageScope = "workspace") =>
        [...queryKeys.policy.all(), "default", pageScope] as const,
    },
    domains: {
      all: () => ["domains", ...scope()] as const,
      list: () => [...queryKeys.domains.all(), "list"] as const,
    },
    org: {
      // Current-org reads, keyed per URL scope like every other namespace. On
      // /w/ pages the org slot is "default" (the org-id regex only matches
      // /org/ paths) and the WORKSPACE id is the real discriminator: globally
      // unique, so entries never bleed across orgs. A consumer on a route
      // matching NEITHER regex would key to ["org","default","default"] and
      // must not trust that entry across org switches.
      all: () => ["org", ...scope()] as const,
      membership: () => [...queryKeys.org.all(), "membership"] as const,
      connectionTestOrganization: () =>
        [...queryKeys.org.all(), "connection-test-organization"] as const,
    },
    orgMembers: {
      all: () => ["org-members", ...scope()] as const,
      list: () => [...queryKeys.orgMembers.all(), "list"] as const,
    },
    grants: {
      all: () => ["grants", ...scope()] as const,
      agent: (agentId: string) =>
        [...queryKeys.grants.all(), "agent", agentId] as const,
      connection: (connectionId: string) =>
        [...queryKeys.grants.all(), "connection", connectionId] as const,
      /** Every secret's agent view (`secret(id)` below): agent CRUD
       * changes their rows. */
      secrets: () => [...queryKeys.grants.all(), "secret"] as const,
      secret: (secretId: string) =>
        [...queryKeys.grants.secrets(), secretId] as const,
    },
    connections: {
      root: () => ["connections"] as const,
      all: () => [...queryKeys.connections.root(), ...scope()] as const,
      list: (pageScope: PageScope = "workspace") =>
        [...queryKeys.connections.all(), "list", pageScope] as const,
      byProvider: (provider: string) =>
        [...queryKeys.connections.all(), "provider", provider] as const,
      githubInstallations: (pageScope: PageScope = "workspace") =>
        [
          ...queryKeys.connections.all(),
          "github-installations",
          pageScope,
        ] as const,
      githubConnectionRepos: (
        connectionId: string,
        pageScope: PageScope = "workspace",
      ) =>
        [
          ...queryKeys.connections.all(),
          "github-connection-repos",
          pageScope,
          connectionId,
        ] as const,
    },
    workspaces: {
      all: () => ["workspaces", ...scope()] as const,
      // organizationId only when explicitly overridden (account-route picker).
      list: (organizationId?: string) =>
        [
          ...queryKeys.workspaces.all(),
          "list",
          organizationId ?? "url",
        ] as const,
    },
    appPermissionDefinitions: {
      // Global static catalog (identical across orgs/workspaces) — deliberately
      // not scope-keyed.
      all: () => ["app-permission-definitions"] as const,
      list: () =>
        [...queryKeys.appPermissionDefinitions.all(), "list"] as const,
    },
    awsExternalId: {
      // The org's AWS sts:ExternalId, read from the connect popup — whose
      // pathname is `/app-connect/<provider>` and so carries NO scope for
      // `scope()` to read (the ids are in the query string). Keying on the
      // explicit scope instead of the URL is what keeps two popups opened for
      // different tenants from sharing one cache entry.
      all: (scope?: { workspaceId?: string; orgId?: string }) =>
        [
          "aws-external-id",
          scope?.orgId ?? "-",
          scope?.workspaceId ?? "-",
        ] as const,
    },
    appConfig: {
      all: () => ["appConfig", ...scope()] as const,
      status: (provider: string, pageScope: PageScope) =>
        [...queryKeys.appConfig.all(), provider, pageScope] as const,
      configured: (pageScope: PageScope) =>
        [...queryKeys.appConfig.all(), "configured", pageScope] as const,
      envDefaults: () => [...queryKeys.appConfig.all(), "envDefaults"] as const,
    },
    reachableApps: {
      all: () => ["reachableApps", ...scope()] as const,
      available: () => [...queryKeys.reachableApps.all(), "available"] as const,
    },
    counts: {
      all: () => ["counts", ...scope()] as const,
    },
    // Instance metadata is deployment-global — no org/workspace scope key.
    instance: {
      all: () => ["instance"] as const,
    },
    // The account is PER-USER, deliberately unscoped (the instance
    // precedent): what deleting it does to the user's organizations does not
    // depend on which one the URL happens to name.
    user: {
      all: () => ["user"] as const,
      deletionImpact: () =>
        [...queryKeys.user.all(), "deletion-impact"] as const,
    },
    /**
     * `GET /v2/me`: who you are and your organizations. The call names no
     * organization (`lib/api/me.ts`), so its key names none either: one
     * answer for every organization's pages. A write that changes your
     * organizations or your role in one refreshes it.
     */
    me: () => ["me"] as const,
    installInfo: {
      all: () => ["install-info", ...scope()] as const,
    },
    vaults: {
      all: () => ["vaults", ...scope()] as const,
      list: () => [...queryKeys.vaults.all(), "list"] as const,
    },
    activity: {
      all: () => ["activity", ...scope()] as const,
      list: (params: object) =>
        [...queryKeys.activity.all(), "list", params] as const,
    },
    approvals: {
      all: () => ["approvals", ...scope()] as const,
      list: () => [...queryKeys.approvals.all(), "list"] as const,
    },
    appBlocklist: {
      all: () => ["appBlocklist", ...scope()] as const,
      byProvider: (provider: string) =>
        [...queryKeys.appBlocklist.all(), provider] as const,
    },
    dropbox: {
      all: () => ["dropbox", ...scope()] as const,
      folders: (connectionId: string, path: string) =>
        [...queryKeys.dropbox.all(), "folders", connectionId, path] as const,
    },
    googleDrive: {
      all: () => ["googleDrive", ...scope()] as const,
      folders: (connectionId: string, parentId: string) =>
        [
          ...queryKeys.googleDrive.all(),
          "folders",
          connectionId,
          parentId,
        ] as const,
      folderNames: (connectionId: string, ids: string) =>
        [...queryKeys.googleDrive.all(), "names", connectionId, ids] as const,
    },
    onepassword: {
      all: () => ["onepassword", ...scope()] as const,
      status: () => [...queryKeys.onepassword.all(), "status"] as const,
      vaults: () => [...queryKeys.onepassword.all(), "vaults"] as const,
      items: (vaultId: string) =>
        [...queryKeys.onepassword.all(), "items", vaultId] as const,
      fields: (vaultId: string, itemId: string) =>
        [...queryKeys.onepassword.all(), "fields", vaultId, itemId] as const,
    },
    /**
     * The `/v2` screens' keys. Scoped by organization only: a `/v2` read
     * never depends on the URL's workspace. Each resource has a `root()` so
     * one invalidation sweeps all of its keys.
     */
    v2: {
      /** `orgId`: an organization the page does not name, read by name (the
       *  sidebar on `/account`). Its answers are that organization's. */
      root: (orgId?: string) => ["v2", orgId ?? orgScope()] as const,
      /** Where an old `/w/` link goes (`OldWorkspaceLink`), with the agent's
       *  connect request it carries, if any. */
      oldLink: (pathname: string, connect: string | null = null) =>
        [...queryKeys.v2.root(), "old-link", pathname, connect] as const,
      vaults: {
        root: (orgId?: string) =>
          [...queryKeys.v2.root(orgId), "vaults"] as const,
        /** `orgId`: an organization the URL does not name (the sidebar on
         *  `/account`). The list is that organization's, under its root. */
        list: (q: string, cursor: string | null, orgId?: string) =>
          [...queryKeys.v2.vaults.root(orgId), "list", q, cursor] as const,
        /** The person's own personal vault (the sidebar, when the list's
         *  first page does not hold it). `orgId` as for `list`. */
        personal: (orgId?: string) =>
          [...queryKeys.v2.vaults.root(orgId), "personal"] as const,
        detail: (id: string) =>
          [...queryKeys.v2.vaults.root(), "detail", id] as const,
        /** The first vaults that match, for a vault picker. */
        picker: (q: string) =>
          [...queryKeys.v2.vaults.root(), "picker", q] as const,
      },
      items: {
        root: () => [...queryKeys.v2.root(), "items"] as const,
        /** Every vault's item list, and no single item. */
        lists: () => [...queryKeys.v2.items.root(), "list"] as const,
        list: (vaultId: string) =>
          [...queryKeys.v2.items.lists(), vaultId] as const,
        /** A vault's deleted items. Under `lists()`, so every write that
         *  refreshes the lists refreshes this one too. */
        deleted: (vaultId: string) =>
          [...queryKeys.v2.items.lists(), "deleted", vaultId] as const,
        detail: (id: string) =>
          [...queryKeys.v2.items.root(), "detail", id] as const,
      },
      permissions: {
        root: () => [...queryKeys.v2.root(), "permissions"] as const,
        detail: (itemId: string) =>
          [...queryKeys.v2.permissions.root(), "detail", itemId] as const,
      },
      /** The apps that can be connected (`GET /v2/apps`). */
      apps: {
        root: () => [...queryKeys.v2.root(), "apps"] as const,
        /** `vaultId` null: the list with no vault named. */
        list: (vaultId: string | null = null) =>
          [...queryKeys.v2.apps.root(), "list", vaultId] as const,
      },
      agents: {
        root: () => [...queryKeys.v2.root(), "agents"] as const,
        /** `vaultId` null: every vault the person can use (the Agents
         *  page with no Vault filter). */
        list: (vaultId: string | null, q: string, cursor: string | null) =>
          [...queryKeys.v2.agents.root(), "list", vaultId, q, cursor] as const,
        detail: (id: string) =>
          [...queryKeys.v2.agents.root(), "detail", id] as const,
      },
      /** The person's own API keys (`GET /v2/keys`). */
      apiKeys: {
        root: () => [...queryKeys.v2.root(), "api-keys"] as const,
        list: () => [...queryKeys.v2.apiKeys.root(), "list"] as const,
        /** The first-run check for the key `onecli login` made. */
        cliLogin: () => [...queryKeys.v2.apiKeys.root(), "cli-login"] as const,
        /** The person's own signed-in agent: their live `onecli login` key. */
        yourAgent: () =>
          [...queryKeys.v2.apiKeys.root(), "your-agent"] as const,
      },
      /** The organization's own OAuth apps (`/v2/org/apps`). */
      orgApps: {
        root: () => [...queryKeys.v2.root(), "org-apps"] as const,
        list: () => [...queryKeys.v2.orgApps.root(), "list"] as const,
        detail: (provider: string) =>
          [...queryKeys.v2.orgApps.root(), "detail", provider] as const,
      },
      /** A vault's password managers: the paired ones (`/v2`), and what the
       *  gateway says of each. The vault is its own part, so one vault's
       *  reads share a prefix and another vault's are never touched. */
      sources: {
        root: () => [...queryKeys.v2.root(), "sources"] as const,
        vault: (vaultId: string) =>
          [...queryKeys.v2.sources.root(), vaultId] as const,
        list: (vaultId: string) =>
          [...queryKeys.v2.sources.vault(vaultId), "list"] as const,
        status: (vaultId: string, provider: string) =>
          [...queryKeys.v2.sources.vault(vaultId), "status", provider] as const,
      },
      /** The request log and its counts. Read-only, 30 s stale, never
       *  invalidated by a write. */
      activity: {
        root: () => [...queryKeys.v2.root(), "activity"] as const,
        /** The vault is its own part, so one vault's pages share a prefix. */
        vaultLists: (vault: string | null) =>
          [...queryKeys.v2.activity.root(), "list", vault] as const,
        list: (
          filters: import("./v2-activity").ActivityFilters,
          cursor: string | null,
        ) =>
          [
            ...queryKeys.v2.activity.vaultLists(filters.vault ?? null),
            filters,
            cursor,
          ] as const,
        /** The first-run check for a call the Test key answered. */
        firstTestCall: (vaultId: string) =>
          [...queryKeys.v2.activity.root(), "first-call", vaultId] as const,
      },
      /** The Overview's totals (`GET /v2/counts`). Any vault, item or agent
       *  write can move them, so they are read again when stale. */
      counts: () => [...queryKeys.v2.root(), "counts"] as const,
      usage: {
        root: () => [...queryKeys.v2.root(), "usage"] as const,
        summary: (
          days: import("./v2-usage").UsageDays,
          filters: import("./v2-usage").UsageFilters,
        ) => [...queryKeys.v2.usage.root(), "summary", days, filters] as const,
        vaultNames: () =>
          [...queryKeys.v2.usage.root(), "vault-names"] as const,
        agentNames: () =>
          [...queryKeys.v2.usage.root(), "agent-names"] as const,
      },
      /** `GET /v2/approvals`: the requests waiting on the person, per vault
       *  (null: every vault). Activity's waiting box reads it. */
      approvals: {
        root: () => [...queryKeys.v2.root(), "approvals"] as const,
        list: (vault: string | null) =>
          [...queryKeys.v2.approvals.root(), "list", vault] as const,
      },
      // The agent screens: the Agents tab, connect and the agent page.
      /** Every vault's agent list (`agents.list`), and no single agent. */
      agentLists: () => [...queryKeys.v2.agents.root(), "list"] as const,
      /** One vault's agent lists, every search and page. */
      vaultAgentLists: (vaultId: string) =>
        [...queryKeys.v2.agentLists(), vaultId] as const,
      /** The connect dialog's check for a new agent on a vault. */
      agentArrival: (vaultId: string, since: string) =>
        [...queryKeys.v2.agents.root(), "arrival", vaultId, since] as const,
      /** The "agent connected" banner's reads, whatever it was closed for. */
      newAgentLists: () => [...queryKeys.v2.agents.root(), "new"] as const,
      /** The banner's read: the person's new agents after the ones they
       *  closed it for (`null`: never closed). */
      newAgents: (closedAt: string | null) =>
        [...queryKeys.v2.newAgentLists(), closedAt] as const,
      /** The first-run check for any agent on a vault. */
      agentPresence: (vaultId: string) =>
        [...queryKeys.v2.agents.root(), "presence", vaultId] as const,
      /**
       * The `/connect-agent` screen. Its URL names no organization, so the
       * one the person picked is in the key itself.
       */
      connectAgent: {
        vaults: (organizationId: string) =>
          ["v2", organizationId, "connect-agent", "vaults"] as const,
        personalVault: (organizationId: string) =>
          ["v2", organizationId, "connect-agent", "personal-vault"] as const,
      },
    },
  };
  return queryKeys;
};

export type QueryKeys = ReturnType<typeof queryKeysFor>;
