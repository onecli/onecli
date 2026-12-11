import type { ApiScope } from "./api-scope";

/**
 * The query keys of one scope: the organization the page being drawn
 * names. Hooks take them from `useQueryKeys()`, which reads
 * the router's pathname, never `window.location`: an address read while a
 * navigation renders is still the previous page's, and its organization's
 * cached answers would be shown in the next one. Every key that depends on
 * the organization carries it, so two organizations never share an entry.
 */
export const queryKeysFor = (apiScope: ApiScope) => {
  /** The organization of the page, for the `/v1` keys. */
  const scope = () => [apiScope.organizationId ?? "default"] as const;

  /**
   * The `/v2` keys' scope. `/v2` screens live under `/o/<id>` URLs, so this
   * is the URL's organization.
   */
  const orgScope = () => apiScope.organizationId ?? "default";

  const queryKeys = {
    /** The `/v1` scope (the organization) on its own, for keys kept
     *  beside the code that reads them. */
    scope,
    org: {
      // Current-org reads, keyed per URL scope like every other namespace. A
      // consumer on a route that names no organization keys to
      // ["org","default"] and must not trust that entry across org switches.
      all: () => ["org", ...scope()] as const,
      membership: () => [...queryKeys.org.all(), "membership"] as const,
    },
    orgMembers: {
      all: () => ["org-members", ...scope()] as const,
      list: () => [...queryKeys.orgMembers.all(), "list"] as const,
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
      all: (scope?: { vaultId?: string; orgId?: string }) =>
        [
          "aws-external-id",
          scope?.orgId ?? "-",
          scope?.vaultId ?? "-",
        ] as const,
    },
    // The account is PER-USER, deliberately unscoped: what deleting it does
    // to the user's organizations does not depend on which one the URL
    // happens to name.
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
    /**
     * The `/v2` screens' keys. Scoped by organization only: a `/v2` read
     * never depends on the URL's vault. Each resource has a `root()` so
     * one invalidation sweeps all of its keys.
     */
    v2: {
      /** `orgId`: an organization the page does not name, read by name (the
       *  sidebar on `/account`). Its answers are that organization's. */
      root: (orgId?: string) => ["v2", orgId ?? orgScope()] as const,
      /** Where a short link (`/v/<vaultId>`) goes, with the query it
       *  carries. */
      vaultLink: (vaultId: string, query: string) =>
        [...queryKeys.v2.root(), "vault-link", vaultId, query] as const,
      vaults: {
        root: (orgId?: string) =>
          [...queryKeys.v2.root(orgId), "vaults"] as const,
        /** `orgId`: an organization the URL does not name (the sidebar on
         *  `/account`). The list is that organization's, under its root. */
        list: (q: string, cursor: string | null, orgId?: string) =>
          [...queryKeys.v2.vaults.root(orgId), "list", q, cursor] as const,
        detail: (id: string) =>
          [...queryKeys.v2.vaults.root(), "detail", id] as const,
        /** The first vaults that match, for a vault picker. */
        picker: (q: string) =>
          [...queryKeys.v2.vaults.root(), "picker", q] as const,
      },
      services: {
        root: () => [...queryKeys.v2.root(), "services"] as const,
        /** Every vault's service list, and no single service. */
        lists: () => [...queryKeys.v2.services.root(), "list"] as const,
        list: (vaultId: string) =>
          [...queryKeys.v2.services.lists(), vaultId] as const,
        /** One page of a vault's services. */
        page: (vaultId: string, cursor: string | null) =>
          [...queryKeys.v2.services.list(vaultId), cursor] as const,
        /** Every service of a vault, read page after page. */
        every: (vaultId: string) =>
          [...queryKeys.v2.services.list(vaultId), "every"] as const,
        /** A vault's deleted services. Under `lists()`, so every write that
         *  refreshes the lists refreshes this one too. */
        deleted: (vaultId: string) =>
          [...queryKeys.v2.services.lists(), "deleted", vaultId] as const,
        detail: (id: string) =>
          [...queryKeys.v2.services.root(), "detail", id] as const,
      },
      permissions: {
        root: () => [...queryKeys.v2.root(), "permissions"] as const,
        detail: (serviceId: string) =>
          [...queryKeys.v2.permissions.root(), "detail", serviceId] as const,
      },
      /** The apps that can be connected (`GET /v2/apps`). */
      apps: {
        root: () => [...queryKeys.v2.root(), "apps"] as const,
        /** `vaultId` null: the list with no vault named. */
        list: (vaultId: string | null = null) =>
          [...queryKeys.v2.apps.root(), "list", vaultId] as const,
      },
      /** The person's own API keys (`GET /v2/keys`). */
      apiKeys: {
        root: () => [...queryKeys.v2.root(), "api-keys"] as const,
        list: () => [...queryKeys.v2.apiKeys.root(), "list"] as const,
      },
      /** `/v2` identities: a vault's, and people's computers. */
      identities: {
        root: () => [...queryKeys.v2.root(), "identities"] as const,
        /** Every list of identities, and no single one. */
        lists: () => [...queryKeys.v2.identities.root(), "list"] as const,
        /** One vault's two lists, every page. */
        vaultLists: (vaultId: string) =>
          [...queryKeys.v2.identities.lists(), vaultId] as const,
        /** One page of a vault's identities, or of the computers of the
         *  people who can use it. */
        list: (
          vaultId: string,
          kind: import("./v2-identities").IdentityKind,
          cursor: string | null,
        ) =>
          [
            ...queryKeys.v2.identities.vaultLists(vaultId),
            kind,
            cursor,
          ] as const,
        /** The person's own computers, page after page. */
        ownComputers: () =>
          [...queryKeys.v2.identities.lists(), "own-computers"] as const,
        detail: (id: string) =>
          [...queryKeys.v2.identities.root(), "detail", id] as const,
        /** One identity's auth keys, page after page. */
        authKeys: (id: string) =>
          [...queryKeys.v2.identities.root(), "auth-keys", id] as const,
        /** The first-run check for the computer `onecli login` made. */
        firstComputer: () =>
          [...queryKeys.v2.identities.root(), "first-computer"] as const,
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
      usage: {
        root: () => [...queryKeys.v2.root(), "usage"] as const,
        summary: (
          days: import("./v2-usage").UsageDays,
          filters: import("./v2-usage").UsageFilters,
        ) => [...queryKeys.v2.usage.root(), "summary", days, filters] as const,
        vaultNames: () =>
          [...queryKeys.v2.usage.root(), "vault-names"] as const,
        /** One vault's sessions, or (null) the organization's. */
        sessionNames: (vault: string | null) =>
          [...queryKeys.v2.usage.root(), "session-names", vault] as const,
      },
      /** `GET /v2/approvals`: the requests waiting on the person, per vault
       *  (null: every vault). Activity's waiting box reads it. */
      approvals: {
        root: () => [...queryKeys.v2.root(), "approvals"] as const,
        list: (vault: string | null) =>
          [...queryKeys.v2.approvals.root(), "list", vault] as const,
      },
      /** `/v2/agent-sessions`. The vault and the state are their own
       *  parts, so one vault's lists share a prefix. */
      agentSessions: {
        root: () => [...queryKeys.v2.root(), "agent-sessions"] as const,
        /** Every list, and no single session. */
        lists: () => [...queryKeys.v2.agentSessions.root(), "list"] as const,
        /** One vault's lists (null: every vault's), every state, search
         *  and page. */
        vaultLists: (vaultId: string | null) =>
          [...queryKeys.v2.agentSessions.lists(), vaultId] as const,
        list: (
          vaultId: string | null,
          status: import("./v2-agent-sessions").SessionListState | null,
          q: string,
          cursor: string | null,
          /** Only what this identity started. null: whoever started it. */
          identityId: string | null = null,
        ) =>
          [
            ...queryKeys.v2.agentSessions.vaultLists(vaultId),
            status,
            q,
            cursor,
            identityId,
          ] as const,
        detail: (id: string) =>
          [...queryKeys.v2.agentSessions.root(), "detail", id] as const,
        /** The live sessions that list one service. Under the vault's
         *  lists, so a session write refreshes it with them. */
        ofService: (vaultId: string, serviceId: string) =>
          [
            ...queryKeys.v2.agentSessions.vaultLists(vaultId),
            "service",
            serviceId,
          ] as const,
        /** The first-run check for the person's first live session. */
        firstLive: (vaultId: string) =>
          [
            ...queryKeys.v2.agentSessions.root(),
            "first-live",
            vaultId,
          ] as const,
      },
      /** `/v2/access-requests`: what sessions asked for. */
      accessRequests: {
        root: () => [...queryKeys.v2.root(), "access-requests"] as const,
        /** What waits for an answer, on one vault or (null) on all. */
        waiting: (vaultId: string | null) =>
          [...queryKeys.v2.accessRequests.root(), "waiting", vaultId] as const,
        /** What one session asked for and nobody answered yet. */
        waitingOfSession: (vaultId: string, sessionId: string) =>
          [
            ...queryKeys.v2.accessRequests.waiting(vaultId),
            "session",
            sessionId,
          ] as const,
        /** Every page of what one session asked for. */
        sessionPages: (sessionId: string) =>
          [
            ...queryKeys.v2.accessRequests.root(),
            "session",
            sessionId,
          ] as const,
        /** Everything one session asked for, answered or not, by page. */
        ofSession: (sessionId: string, cursor: string | null) =>
          [
            ...queryKeys.v2.accessRequests.sessionPages(sessionId),
            cursor,
          ] as const,
        /** How many wait, over every vault the person can use. */
        waitingCount: () =>
          [...queryKeys.v2.accessRequests.root(), "waiting-count"] as const,
      },
      /**
       * The `/start-session` screen. Its URL names no organization, so the
       * one the person picked is in the key itself.
       */
      startSession: {
        vaults: (organizationId: string) =>
          [
            ...queryKeys.v2.root(organizationId),
            "start-session",
            "vaults",
          ] as const,
        sources: (organizationId: string, vaultId: string) =>
          [
            ...queryKeys.v2.root(organizationId),
            "start-session",
            "sources",
            vaultId,
          ] as const,
        services: (organizationId: string, vaultId: string) =>
          [
            ...queryKeys.v2.root(organizationId),
            "start-session",
            "services",
            vaultId,
          ] as const,
      },
    },
  };
  return queryKeys;
};

export type QueryKeys = ReturnType<typeof queryKeysFor>;
