import type { ApiScope } from "./api-scope";
import type { ServiceListFilter } from "./v2-services";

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
    connectFields: {
      // What a connection's connect form starts from, read in the connect
      // popup. Keyed on the scope the window was told, as `awsExternalId`
      // is: its address names no organization for `scope()` to read.
      one: (
        scope: { vaultId?: string; orgId?: string },
        connectionId: string,
      ) =>
        [
          "connect-fields",
          scope.orgId ?? "-",
          scope.vaultId ?? "-",
          connectionId,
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
     * `POST /v2/signups/lookup`: the sign-up a claim link names, read before
     * any sign-in. The link's token is never part of the key: one `/claim`
     * page reads one link.
     */
    signupClaim: () => ["signup-claim"] as const,
    /**
     * `GET /v2/mcp-authorizations/{id}`: a chat app's request to connect,
     * as the person who decides reads it. The call names no organization,
     * so its key names none either.
     */
    mcpAuthorization: (id: string) => ["mcp-authorization", id] as const,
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
      /** A vault named by id alone, found in the person's organizations
       *  (the page an app's connect returns to). */
      linkedVault: (vaultId: string) =>
        [...queryKeys.v2.root(), "linked-vault", vaultId] as const,
      /** The agent session whose link opened a connect, with the
       *  organization that holds it, for the page the connect ends on. Its
       *  address may name no organization, so it is keyed by the link's
       *  ids, and by the account that address names (null: it names none). */
      connectSession: (
        vaultId: string,
        sessionId: string,
        serviceId: string | null,
      ) =>
        [
          ...queryKeys.v2.root(),
          "connect-session",
          vaultId,
          sessionId,
          serviceId,
        ] as const,
      /** The account such a page's address names, with no session asked. */
      connectedAccount: (vaultId: string, serviceId: string | null) =>
        [
          ...queryKeys.v2.root(),
          "connected-account",
          vaultId,
          serviceId,
        ] as const,
      vaults: {
        root: (orgId?: string) =>
          [...queryKeys.v2.root(orgId), "vaults"] as const,
        /** Every list of vaults, and no single one. */
        lists: () => [...queryKeys.v2.vaults.root(), "list"] as const,
        /** `orgId`: an organization the URL does not name (the sidebar on
         *  `/account`). The list is that organization's, under its root. */
        list: (q: string, cursor: string | null, orgId?: string) =>
          [...queryKeys.v2.vaults.root(orgId), "list", q, cursor] as const,
        /** Every single vault, and no list. */
        details: () => [...queryKeys.v2.vaults.root(), "detail"] as const,
        detail: (id: string) => [...queryKeys.v2.vaults.details(), id] as const,
        /** The first vaults that match, for a vault picker. */
        picker: (q: string) =>
          [...queryKeys.v2.vaults.root(), "picker", q] as const,
      },
      services: {
        /** `orgId`: an organization the page does not name (a connect
         *  page, which a vault's connect link opened). */
        root: (orgId?: string) =>
          [...queryKeys.v2.root(orgId), "services"] as const,
        /** Every vault's service list, and no single service. */
        lists: () => [...queryKeys.v2.services.root(), "list"] as const,
        list: (vaultId: string) =>
          [...queryKeys.v2.services.lists(), vaultId] as const,
        /** Get started's check for a service of the vault's own. Under the
         *  vault's list, so a service write asks it again. */
        setup: (vaultId: string) =>
          [...queryKeys.v2.services.list(vaultId), "setup"] as const,
        /** One page of a vault's services: of every kind, of one kind, or
         *  of one secret manager's keys. */
        page: (
          vaultId: string,
          cursor: string | null,
          { kind = null, source = null }: ServiceListFilter = {},
        ) =>
          kind === null && source === null
            ? ([...queryKeys.v2.services.list(vaultId), cursor] as const)
            : ([
                ...queryKeys.v2.services.list(vaultId),
                cursor,
                kind,
                source,
              ] as const),
        /** Every service of a vault, read page after page. */
        every: (vaultId: string) =>
          [...queryKeys.v2.services.list(vaultId), "every"] as const,
        /** Every app of a vault, read page after page with no limit. */
        everyApp: (vaultId: string) =>
          [...queryKeys.v2.services.list(vaultId), "every", "app"] as const,
        /** A vault's deleted services. Under `lists()`, so every write that
         *  refreshes the lists refreshes this one too. */
        deleted: (vaultId: string) =>
          [...queryKeys.v2.services.lists(), "deleted", vaultId] as const,
        /** What agents asked for on a vault and it lacks. Under `lists()`:
         *  a service that is added leaves this list too. */
        requested: (vaultId: string) =>
          [...queryKeys.v2.services.lists(), "requested", vaultId] as const,
        /** The order a vault's LLM keys are tried in. Under the vault's
         *  list, so a key added or removed asks it again. */
        llmKeyOrder: (vaultId: string) =>
          [...queryKeys.v2.services.list(vaultId), "llm-key-order"] as const,
        /** Which of a vault's LLM keys rest now. Under the vault's list, so
         *  a service write (a value replaced, a sign-in) asks it again. */
        llmKeyRests: (vaultId: string) =>
          [...queryKeys.v2.services.list(vaultId), "llm-key-rests"] as const,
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
      /** `/v2` machine identities: each belongs to one vault. */
      machines: {
        root: () => [...queryKeys.v2.root(), "machines"] as const,
        /** Every list of machines, and no single one. */
        lists: () => [...queryKeys.v2.machines.root(), "list"] as const,
        /** One vault's list, every page. */
        vaultLists: (vaultId: string) =>
          [...queryKeys.v2.machines.lists(), vaultId] as const,
        /** One page of a vault's machines. */
        list: (vaultId: string, cursor: string | null) =>
          [...queryKeys.v2.machines.vaultLists(vaultId), cursor] as const,
        /** Get started's check for a machine of the vault. */
        setup: (vaultId: string) =>
          [...queryKeys.v2.machines.vaultLists(vaultId), "setup"] as const,
        detail: (id: string) =>
          [...queryKeys.v2.machines.root(), "detail", id] as const,
        /** One machine's auth keys, page after page. */
        authKeys: (id: string) =>
          [...queryKeys.v2.machines.root(), "auth-keys", id] as const,
      },
      /** The person's own devices (`/v2/me/devices`): on `/account`, every
       *  organization's (scope "default"); under `/o`, that one's. */
      devices: {
        root: () => [...queryKeys.v2.root(), "devices"] as const,
        /** The list, page after page. */
        list: () => [...queryKeys.v2.devices.root(), "list"] as const,
        /** The first-run check for the device `onecli login` made. */
        firstDevice: () =>
          [...queryKeys.v2.devices.root(), "first-device"] as const,
        /** Get started's check for a device of the person's. */
        setup: () => [...queryKeys.v2.devices.root(), "setup"] as const,
        /** Whether a device of the person's is signed in here. */
        signedIn: () => [...queryKeys.v2.devices.root(), "signed-in"] as const,
      },
      /** The organization's own OAuth apps (`/v2/org/apps`). */
      orgApps: {
        root: () => [...queryKeys.v2.root(), "org-apps"] as const,
        list: () => [...queryKeys.v2.orgApps.root(), "list"] as const,
        detail: (provider: string) =>
          [...queryKeys.v2.orgApps.root(), "detail", provider] as const,
      },
      /** The chat apps that may connect over MCP (`/v2/org/mcp-apps`).
       *  `orgId`: an organization the page does not name (the page that
       *  approves a chat app). */
      orgMcpApps: {
        root: (orgId?: string) =>
          [...queryKeys.v2.root(orgId), "org-mcp-apps"] as const,
        list: () => [...queryKeys.v2.orgMcpApps.root(), "list"] as const,
      },
      /** A vault's secret managers: the connected ones, one with its
       *  live state, and what one holds. The vault is its own part, so one
       *  vault's reads share a prefix and another vault's are never touched. */
      sources: {
        root: () => [...queryKeys.v2.root(), "sources"] as const,
        vault: (vaultId: string) =>
          [...queryKeys.v2.sources.root(), vaultId] as const,
        list: (vaultId: string) =>
          [...queryKeys.v2.sources.vault(vaultId), "list"] as const,
        detail: (vaultId: string, sourceId: string) =>
          [...queryKeys.v2.sources.vault(vaultId), "detail", sourceId] as const,
        entries: (
          vaultId: string,
          sourceId: string,
          parent: string | null,
          search: string,
        ) =>
          [
            ...queryKeys.v2.sources.vault(vaultId),
            "entries",
            sourceId,
            parent,
            search,
          ] as const,
      },
      /** The request log and its counts. Read-only, 30 s stale, and read
       *  again when a change notice names their vault (`lib/live`). */
      activity: {
        /** `orgId`: another organization's, as `v2.root` reads it. */
        root: (orgId?: string) =>
          [...queryKeys.v2.root(orgId), "activity"] as const,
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
        /** New agent session's wait for a session's first call. */
        firstCall: (sessionId: string | null) =>
          [...queryKeys.v2.activity.root(), "first-call", sessionId] as const,
      },
      usage: {
        root: () => [...queryKeys.v2.root(), "usage"] as const,
        /** Every count of requests, whatever its span and vault. */
        summaries: () => [...queryKeys.v2.usage.root(), "summary"] as const,
        vaultSummaries: (vault: string | null) =>
          [...queryKeys.v2.usage.summaries(), vault] as const,
        summary: (
          days: import("./v2-usage").UsageDays,
          filters: import("./v2-usage").UsageFilters,
        ) =>
          [
            ...queryKeys.v2.usage.vaultSummaries(filters.vault ?? null),
            days,
            filters,
          ] as const,
        vaultNames: () =>
          [...queryKeys.v2.usage.root(), "vault-names"] as const,
      },
      /** `GET /v2/approvals`: the requests waiting on the person, per vault
       *  (null: every vault). Activity's waiting box reads it. */
      approvals: {
        /** `orgId`: another organization's, as `v2.root` reads it. */
        root: (orgId?: string) =>
          [...queryKeys.v2.root(orgId), "approvals"] as const,
        list: (vault: string | null) =>
          [...queryKeys.v2.approvals.root(), "list", vault] as const,
      },
      /** `/v2/agent-sessions`. The vault and the state are their own
       *  parts, so one vault's lists share a prefix. */
      agentSessions: {
        /** `orgId`: another organization's, as `v2.root` reads it. */
        root: (orgId?: string) =>
          [...queryKeys.v2.root(orgId), "agent-sessions"] as const,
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
        details: () =>
          [...queryKeys.v2.agentSessions.root(), "detail"] as const,
        detail: (id: string) =>
          [...queryKeys.v2.agentSessions.details(), id] as const,
        /** The live sessions that list one service. Under the vault's
         *  lists, so a session write refreshes it with them. */
        ofService: (vaultId: string, serviceId: string) =>
          [
            ...queryKeys.v2.agentSessions.vaultLists(vaultId),
            "service",
            serviceId,
          ] as const,
        /** Get started's check for a session of the vault, live or over. */
        setup: (vaultId: string) =>
          [...queryKeys.v2.agentSessions.vaultLists(vaultId), "setup"] as const,
        /** New agent session's wait for the session an agent starts
         *  outside the dashboard. */
        arrival: (
          vaultId: string,
          match: {
            starter: string;
            provider: string | null;
            machineName: string | null;
          },
        ) =>
          [
            ...queryKeys.v2.agentSessions.vaultLists(vaultId),
            "arrival",
            match.starter,
            match.provider,
            match.machineName,
          ] as const,
      },
      /**
       * The approve page (`/approve/<vaultId>/<sessionId>`). Its URL names
       * no organization: the lookup is keyed by the ids of the link, and
       * every read after it by the organization the lookup found.
       */
      approve: {
        link: (vaultId: string, sessionId: string) =>
          [
            ...queryKeys.v2.root(),
            "approve",
            "link",
            vaultId,
            sessionId,
          ] as const,
        session: (organizationId: string, sessionId: string) =>
          [
            ...queryKeys.v2.root(organizationId),
            "approve",
            "session",
            sessionId,
          ] as const,
        waiting: (organizationId: string, vaultId: string) =>
          [
            ...queryKeys.v2.root(organizationId),
            "approve",
            "waiting",
            vaultId,
          ] as const,
      },
      /**
       * A pick of a vault (the claim page, a connect link's pick, the page
       * that approves a chat app). Its URL names no organization, so the
       * one the person picked is in the key itself.
       */
      vaultPick: {
        vaults: (organizationId: string) =>
          [
            ...queryKeys.v2.root(organizationId),
            "vault-pick",
            "vaults",
          ] as const,
        services: (organizationId: string, vaultId: string) =>
          [
            ...queryKeys.v2.root(organizationId),
            "vault-pick",
            "services",
            vaultId,
          ] as const,
        apps: (organizationId: string) =>
          [...queryKeys.v2.root(organizationId), "vault-pick", "apps"] as const,
      },
    },
  };
  return queryKeys;
};

export type QueryKeys = ReturnType<typeof queryKeysFor>;
