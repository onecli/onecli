/**
 * Matches `/org/<orgId>` or the short `/o/<orgId>` at the start of a
 * pathname and captures the id. The dashboard's screens live under `/o/`; `/org/`
 * stays until its pages are removed.
 */
export const ORG_PATH_RE = /^\/(?:org|o)\/([^/]+)(?=\/|$)/;

/** Matches only the short `/o/<orgId>` form: the dashboard's screens. */
export const SCREENS_PATH_RE = /^\/o\/([^/]+)(?=\/|$)/;

/** Whether `pathname` is one of the dashboard's screens, which draw the shell. */
export const isScreensPath = (pathname: string): boolean =>
  SCREENS_PATH_RE.test(pathname);

/**
 * The organization a screen's URL names, decoded, or null off those
 * screens. Decoded because the builders below encode what they are given.
 */
export const screensOrgId = (pathname: string): string | null => {
  const raw = pathname.match(SCREENS_PATH_RE)?.[1];
  if (raw === undefined) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

/**
 * The first-run steps of a new account: `/o/<orgId>/onboarding`. Under the
 * organization, so every call the steps make is scoped by the address like
 * any other screen's. Outside the dashboard: they draw their own page.
 */
const ONBOARDING_PATH_RE = /^\/o\/[^/]+\/onboarding(?=\/|$)/;

export const isOnboardingPath = (pathname: string): boolean =>
  ONBOARDING_PATH_RE.test(pathname);

/**
 * Whether `pathname` draws the dashboard: the home page (which forwards
 * into it), and every short link, org and account URL. What a wait on one
 * of them should look like is the dashboard's own skeleton; any other
 * page (sign-in, onboarding, a join link) has its own look.
 */
export const isDashboardPath = (pathname: string): boolean =>
  (pathname === "/" || /^\/(v|org|o|account)(\/|$)/.test(pathname)) &&
  !isOnboardingPath(pathname);

// ── Route builders ──────────────────────────────────────────────────────
//
// Every dashboard URL the app links to, in one place, so a page can move
// by editing a helper rather than hunting template
// literals. The page names are closed unions: a typo is a compile error, and
// a retired page disappears from the union, which flags every link to it.
// Ids are percent-encoded everywhere: they normally come from our own API,
// but a crafted value must not splice extra path segments into a link.

const seg = (id: string) => encodeURIComponent(id);

/**
 * The named pages under `/o/<orgId>/`. `""` forwards to the vault the
 * person last opened. A vault's own pages have their builder below
 * (`vaultPath`).
 */
export type ScreenPage =
  | ""
  | "vaults"
  | "usage"
  | "usage/activity"
  | "settings"
  | "settings/general"
  | "settings/api-keys"
  | "settings/apps"
  | "settings/rules"
  | "settings/mcp"
  | "settings/plan"
  | "settings/members"
  | "settings/groups"
  | "settings/shared-services"
  | "settings/sign-in";

export const screenPath = (orgId: string, page: ScreenPage = ""): string =>
  page === "" ? `/o/${seg(orgId)}` : `/o/${seg(orgId)}/${page}`;

/** The person's own profile, outside any organization. */
export const ACCOUNT_PATH = "/account";

/** The organization's people (the sidebar's Team row). */
export const teamPath = (orgId: string): string =>
  screenPath(orgId, "settings/members");

/**
 * `/o/<orgId>/onboarding?vault=<vaultId>`: the first-run steps, for the
 * vault the new account was given. The vault rides in the address so a
 * reload keeps the page. The API decides whether the person can use it.
 * `from: "terminal"` is the approval page sending a new account on the
 * moment its terminal signed in: the page opens following the agent.
 */
export const onboardingPath = (
  orgId: string,
  vaultId: string,
  from?: "terminal",
): string =>
  `/o/${seg(orgId)}/onboarding?${new URLSearchParams({ vault: vaultId, ...(from ? { from } : {}) }).toString()}`;

/**
 * `/o/<orgId>/vaults`, with the list's search and page: `?q=` is what the
 * person typed, `?cursor=` is the API's own `nextCursor`. Both are left out
 * when empty, so the first page of the whole list is the bare URL.
 */
export const vaultsPath = (
  orgId: string,
  {
    q,
    cursor,
    view,
  }: { q?: string; cursor?: string | null; view?: "grid" | "list" } = {},
): string => {
  const query = new URLSearchParams();
  if (q) query.set("q", q);
  if (cursor) query.set("cursor", cursor);
  // The grid is the default: only the list is written in the URL.
  if (view === "list") query.set("view", "list");
  const qs = query.toString();
  const base = screenPath(orgId, "vaults");
  return qs ? `${base}?${qs}` : base;
};

const SCREENS_VAULT_RE = /^\/o\/[^/]+\/v\/([^/]+)(?=\/|$)/;

/** The vault a screen's URL names, decoded, or null on any other page. */
export const screensVaultId = (pathname: string): string | null => {
  const raw = pathname.match(SCREENS_VAULT_RE)?.[1];
  if (raw === undefined) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
};

/**
 * The pages of a vault, in the sidebar's order. `""` is its Overview, the
 * page a bare vault URL shows.
 */
export const VAULT_PAGES = [
  "",
  "sessions",
  "services",
  "secret-managers",
  "access",
  "activity",
] as const;
export type VaultPage = (typeof VAULT_PAGES)[number];

const SCREENS_VAULT_PAGE_RE = /^\/o\/[^/]+\/v\/[^/]+(?:\/([^/]+))?/;

/**
 * The vault page a screen's URL is on or under (a service is under
 * Services, a session under Agent sessions, a machine under Access),
 * or null off a vault.
 */
export const screensVaultPage = (pathname: string): VaultPage | null => {
  const match = pathname.match(SCREENS_VAULT_PAGE_RE);
  if (!match) return null;
  const page = match[1] ?? "";
  return VAULT_PAGES.find((known) => known === page) ?? null;
};

/** Where a list of a page stands: `?status=`, `?kind=`, `?source=`,
 *  `?cursor=` and `?q=`. Each is left out when empty. */
interface ListPlaceQuery {
  status?: string | null;
  kind?: string | null;
  source?: string | null;
  cursor?: string | null;
  q?: string;
}

/** `base` with the list's place as its query. */
const withListPlace = (
  base: string,
  { status, kind, source, cursor, q }: ListPlaceQuery,
): string => {
  const query = new URLSearchParams();
  if (status) query.set("status", status);
  if (kind) query.set("kind", kind);
  if (source) query.set("source", source);
  if (cursor) query.set("cursor", cursor);
  if (q) query.set("q", q);
  const qs = query.toString();
  return qs ? `${base}?${qs}` : base;
};

/**
 * `/o/<orgId>/v/<vaultId>` and the pages under it, with the place in a
 * page's list: `?status=` for the half of a list that has two (the agent
 * sessions that are over), `?kind=` for one kind of a list that has
 * several (a vault's services), `?source=` for the keys that read from one
 * secret manager, `?cursor=` for a later page (the API's `nextCursor`),
 * `?q=` for its search.
 */
export const vaultPath = (
  orgId: string,
  vaultId: string,
  page: VaultPage = "",
  place: ListPlaceQuery = {},
): string => {
  const vault = `/o/${seg(orgId)}/v/${seg(vaultId)}`;
  return withListPlace(page === "" ? vault : `${vault}/${page}`, place);
};

/** `?open=` on a vault's Services that opens a service in its panel over
 *  the list. */
export const SERVICE_PANEL_PARAM = "open";
/** The tab a link opens the panel on (`?panel=permissions`). Unset: the
 *  first one, Details. */
export const SERVICE_PANEL_TAB_PARAM = "panel";
/** `?reconnect=1`: the panel opens with its app's Reconnect dialog up. */
export const SERVICE_RECONNECT_PARAM = "reconnect";

/** The panel's two tabs, in order: the first is open when it opens. */
export const SERVICE_PANEL_TABS = ["details", "permissions"] as const;
export type ServicePanelTab = (typeof SERVICE_PANEL_TABS)[number];

/**
 * `/o/<orgId>/v/<vaultId>/services?open=<serviceId>`: one service of a
 * vault, in its panel over the vault's Services. A service has no page of
 * its own: its old address (`/services/<serviceId>`) forwards here. `at`
 * opens the panel on its Permissions tab, or with Reconnect up.
 */
export const servicePath = (
  orgId: string,
  vaultId: string,
  serviceId: string,
  at: { tab?: ServicePanelTab; reconnect?: boolean } = {},
): string => {
  const query = new URLSearchParams({ [SERVICE_PANEL_PARAM]: serviceId });
  if (at.tab && at.tab !== SERVICE_PANEL_TABS[0])
    query.set(SERVICE_PANEL_TAB_PARAM, at.tab);
  if (at.reconnect) query.set(SERVICE_RECONNECT_PARAM, "1");
  return `${vaultPath(orgId, vaultId, "services")}?${query.toString()}`;
};

/** `?open=` on a list that opens an agent session in its panel over it. */
export const SESSION_PANEL_PARAM = "open";

/**
 * `/o/<orgId>/v/<vaultId>/sessions?open=<sessionId>`: one agent session, in
 * its panel over its vault's list. A session has no page of its own: its
 * old address (`/sessions/<sessionId>`) forwards here.
 */
export const sessionPath = (
  orgId: string,
  vaultId: string,
  sessionId: string,
): string => {
  const query = new URLSearchParams({ [SESSION_PANEL_PARAM]: sessionId });
  return `${vaultPath(orgId, vaultId, "sessions")}?${query.toString()}`;
};

/** `?request=` on the approve page: the request to show first. */
export const APPROVE_REQUEST_PARAM = "request";

/**
 * `/approve/<vaultId>/<sessionId>?request=<requestId>`: the page that shows
 * what waits for one agent session, opened on that request. It names no
 * organization: the page finds the vault's.
 */
export const approvePath = (
  vaultId: string,
  sessionId: string,
  requestId: string,
): string =>
  `/approve/${seg(vaultId)}/${seg(sessionId)}?${new URLSearchParams({ [APPROVE_REQUEST_PARAM]: requestId }).toString()}`;

/** `/o/<orgId>/usage/activity`: Usage's Activity tab, the request log
 *  over every vault the person can use. */
export const usageActivityPath = (orgId: string): string =>
  screenPath(orgId, "usage/activity");

/** The tabs of a vault's Access page (`?tab=`). `users` is the default. */
export const ACCESS_TABS = ["users", "machines", "groups"] as const;
export type AccessTab = (typeof ACCESS_TABS)[number];

/** `/o/<orgId>/v/<vaultId>/access`, on one of its tabs. The default tab is
 *  left out of the query. */
export const accessPath = (
  orgId: string,
  vaultId: string,
  tab: AccessTab = "users",
): string => {
  const base = vaultPath(orgId, vaultId, "access");
  return tab === "users" ? base : `${base}?tab=${tab}`;
};

/** `/o/<orgId>/v/<vaultId>/access/machines/<machineId>`: one machine
 *  identity of a vault, with the place of its agent sessions list. */
export const machinePath = (
  orgId: string,
  vaultId: string,
  machineId: string,
  place: ListPlaceQuery = {},
): string =>
  withListPlace(
    `${vaultPath(orgId, vaultId, "access")}/machines/${seg(machineId)}`,
    place,
  );

/** `/o/<orgId>/settings/apps/<provider>`: the organization's own OAuth
 *  app for one app. */
export const orgAppPath = (orgId: string, provider: string): string =>
  `${screenPath(orgId, "settings/apps")}/${seg(provider)}`;

/** `/o/<orgId>/settings/shared-services`, with `?cursor=` for a later page of
 *  the list (the API's `nextCursor`). */
export const sharedServicesPath = (
  orgId: string,
  { cursor }: { cursor?: string | null } = {},
): string => {
  const base = screenPath(orgId, "settings/shared-services");
  return cursor
    ? `${base}?${new URLSearchParams({ cursor }).toString()}`
    : base;
};

/** `/o/<orgId>/settings/shared-services/<serviceId>`: one shared service, with the
 *  search (`?q=`) and the page (`?cursor=`) of the vaults it is shared
 *  with. Both are left out when empty. */
export const sharedServicePath = (
  orgId: string,
  serviceId: string,
  { q, cursor }: { q?: string; cursor?: string | null } = {},
): string => {
  const query = new URLSearchParams();
  if (q) query.set("q", q);
  if (cursor) query.set("cursor", cursor);
  const qs = query.toString();
  const base = `${sharedServicesPath(orgId)}/${seg(serviceId)}`;
  return qs ? `${base}?${qs}` : base;
};

/** What a service's link needs to know of it. */
export interface LinkedService {
  id: string;
  /** One of the organization's shared services, not the vault's own. */
  shared: boolean;
}

/**
 * Where a service's name links to, from a vault's pages. The vault's own
 * service: its panel over the vault's Services. A shared service has none
 * there (the vault cannot read it as its own, 404): it links to the
 * organization's page for it when this person may open that
 * (`canOpenShared`), and to nothing when they may not, so the name is
 * drawn as text. Every list that names a service builds its link here.
 */
export const serviceLink = (
  orgId: string,
  vaultId: string,
  service: LinkedService,
  canOpenShared: boolean,
): string | null => {
  if (!service.shared) return servicePath(orgId, vaultId, service.id);
  return canOpenShared ? sharedServicePath(orgId, service.id) : null;
};

/**
 * Where what agents may do with a service is set, for a vault.
 * The vault's own service: its panel, on Permissions. A shared service:
 * the vault's Services page, whose "Shared by your organization" list sets it for this
 * vault, and which everyone who can use the vault can open.
 */
export const servicePermissionPath = (
  orgId: string,
  vaultId: string,
  service: LinkedService,
): string =>
  service.shared
    ? vaultPath(orgId, vaultId, "services")
    : servicePath(orgId, vaultId, service.id, { tab: "permissions" });

/**
 * Where "go to this org" lands: the org switcher, every post-join /
 * post-create redirect, and the fallbacks that need SOME page
 * of the org. `/o/<orgId>`, which forwards to the vault the person last
 * opened there and turns away a person who is not a member. One helper,
 * so the landing moves for all of them at once.
 */
export const orgHomePath = (orgId: string): string => screenPath(orgId);

/**
 * `/v/<vaultId>`: the short link to a vault. It names no organization: the
 * page finds it and forwards into the vault (`VaultLinkForward`). For a
 * caller that knows the vault and not its organization (a landing after
 * sign-in, the page an app's connect returns to).
 */
export const shortVaultPath = (vaultId: string): string => `/v/${seg(vaultId)}`;

/**
 * `/o/<orgId>/v/<vaultId>/connect?<query>`: one connect into a vault, full
 * page and outside the dashboard (what an agent's `?add=` link opens).
 * `query` is a short link's own (`vaultLinkQuery`).
 */
export const vaultConnectPath = (
  orgId: string,
  vaultId: string,
  query: string,
): string =>
  `/o/${seg(orgId)}/v/${seg(vaultId)}/connect${query ? `?${query}` : ""}`;

export interface AppConnectOptions {
  /** Sign in again for this account instead of adding one. */
  connectionId?: string;
  vaultId?: string;
  /** The organization the connect is for: an organization's own (shared)
   *  service. Never with a vault's connect. */
  orgId?: string;
  /** The organization whose settings hold the app's OAuth app, for a full
   *  page with no window to hand "Configure credentials" back to. It does
   *  not make the connection the organization's. */
  settingsOrgId?: string;
  /** The connection was made with a pasted key: an app that also signs in
   *  opens on its key form. Nothing changes for any other app. */
  method?: "api_key";
  /** Go to the app's sign-in at once, with no countdown (a link the
   *  person opened to connect just this). */
  now?: boolean;
  /** One more account of an app the vault has. */
  another?: boolean;
  /** The agent session whose link opened the connect: the page it ends on
   *  offers to let that session use the app. */
  sessionId?: string;
}

/** `/app-connect/<app>`: the connect window of one app. */
export const appConnectPath = (
  appId: string,
  {
    connectionId,
    vaultId,
    orgId,
    settingsOrgId,
    method,
    now,
    another,
    sessionId,
  }: AppConnectOptions = {},
): string => {
  const query = new URLSearchParams();
  if (connectionId) query.set("connectionId", connectionId);
  if (vaultId) query.set("vaultId", vaultId);
  if (orgId) query.set("orgId", orgId);
  if (settingsOrgId) query.set("settingsOrg", settingsOrgId);
  if (method) query.set("method", method);
  if (now) query.set("start", "now");
  if (another) query.set("another", "1");
  if (sessionId) query.set("session", sessionId);
  const qs = query.toString();
  return `/app-connect/${seg(appId)}${qs ? `?${qs}` : ""}`;
};

/** The last-visited org, written client-side on org pages and read by the
 * server's default-org resolution. One definition so writer and reader
 * can't drift. */
export const DEFAULT_ORG_COOKIE = "onecli-default-org";

/** The page where a person claims the account their agent signed up for.
 *  The agent's link adds a token as its fragment, never as a query. */
export const CLAIM_PATH = "/claim";
