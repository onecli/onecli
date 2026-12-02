/**
 * Matches `/w/<workspaceId>` at the start of a pathname and captures the id.
 * Shared across sidebar, header, and navigation helpers so the pattern stays
 * consistent.
 */
export const WORKSPACE_PATH_RE = /^\/w\/([^/]+)(?=\/|$)/;

/**
 * Whether `pathname` is inside a workspace scope for workspace-scoped UI (the
 * approvals bell + pending-approvals poll). Only `/w/<id>` routes are —
 * workspace context comes from the URL, identically in both editions (the
 * whole dashboard is org-scoped).
 *
 * Distinct from `getWorkspaceId()` (`@/lib/api-fetch`), which answers "which
 * workspace id does the URL carry" — `undefined` in flat editions by design.
 */
export const hasWorkspaceContext = (pathname: string): boolean =>
  WORKSPACE_PATH_RE.test(pathname);

/**
 * Matches `/org/<orgId>` or the short `/o/<orgId>` at the start of a
 * pathname and captures the id. The 3.0 screens live under `/o/`; `/org/`
 * stays until its pages are removed.
 */
export const ORG_PATH_RE = /^\/(?:org|o)\/([^/]+)(?=\/|$)/;

/** Matches only the short `/o/<orgId>` form: the 3.0 screens. */
export const SCREENS_PATH_RE = /^\/o\/([^/]+)(?=\/|$)/;

/** Whether `pathname` is one of the 3.0 screens, which draw the new shell. */
export const isScreensPath = (pathname: string): boolean =>
  SCREENS_PATH_RE.test(pathname);

/**
 * The organization a 3.0 screen's URL names, decoded, or null off those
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
 * Whether `pathname` names an org for the scoped reads (the proxy turns
 * `/w/<id>` and `/org/<id>` into the scope headers): every dashboard URL
 * but the account's, which belongs to the person and names none.
 */
export const isOrgScopedPath = (pathname: string): boolean =>
  hasWorkspaceContext(pathname) || ORG_PATH_RE.test(pathname);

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
 * into it), and every workspace, org and account URL. What a wait on one
 * of them should look like is the dashboard's own skeleton; any other
 * page (sign-in, onboarding, a join link) has its own look.
 */
export const isDashboardPath = (pathname: string): boolean =>
  (pathname === "/" || /^\/(w|org|o|account)(\/|$)/.test(pathname)) &&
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
 * The named pages under `/o/<orgId>/`. `""` is the overview. A page that
 * shows one thing has a letter and its own builder below (`v`, `i`, `a`).
 */
export type ScreenPage =
  | ""
  | "vaults"
  | "agents"
  | "usage"
  | "activity"
  | "settings"
  | "settings/general"
  | "settings/api-keys"
  | "settings/apps"
  | "settings/rules"
  | "settings/plan"
  | "settings/members"
  | "settings/groups"
  | "settings/shared-items"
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

/**
 * `/o/<orgId>/agents`: every agent on the vaults the person can use, with
 * the list's place: `?vault=` the Vault filter's pick, `?q=` the search,
 * `?cursor=` the API's own `nextCursor`. Each is left out when empty, so
 * the first page of the whole list is the bare URL.
 */
export const agentsPath = (
  orgId: string,
  {
    vault,
    q,
    cursor,
  }: { vault?: string | null; q?: string; cursor?: string | null } = {},
): string => {
  const query = new URLSearchParams();
  if (vault) query.set("vault", vault);
  if (q) query.set("q", q);
  if (cursor) query.set("cursor", cursor);
  const qs = query.toString();
  const base = screenPath(orgId, "agents");
  return qs ? `${base}?${qs}` : base;
};

const SCREENS_VAULT_RE = /^\/o\/[^/]+\/v\/([^/]+)(?=\/|$)/;

/** The vault a 3.0 screen's URL names, decoded, or null on any other page. */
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
 * The tabs of a vault, in order. The first is the one a bare URL shows.
 * Recently deleted is not a tab: it is a dialog from the vault's menu, so
 * an old `?tab=deleted` link reads as the first tab.
 */
export const VAULT_TABS = ["items", "agents", "people", "activity"] as const;
export type VaultTab = (typeof VAULT_TABS)[number];

/** Reads `?tab=`: an unknown or missing value is the first tab. */
export const vaultTabFrom = (value: string | null | undefined): VaultTab =>
  VAULT_TABS.find((tab) => tab === value) ?? VAULT_TABS[0];

/**
 * `/o/<orgId>/v/<vaultId>`, with `?tab=` for any tab but the first, and the
 * place in the tab's list: `?cursor=` for a later page (the API's
 * `nextCursor`), `?q=` for its search.
 */
export const vaultPath = (
  orgId: string,
  vaultId: string,
  tab: VaultTab = VAULT_TABS[0],
  { cursor, q }: { cursor?: string | null; q?: string } = {},
): string => {
  const query = new URLSearchParams();
  if (tab !== VAULT_TABS[0]) query.set("tab", tab);
  if (cursor) query.set("cursor", cursor);
  if (q) query.set("q", q);
  const qs = query.toString();
  const base = `/o/${seg(orgId)}/v/${seg(vaultId)}`;
  return qs ? `${base}?${qs}` : base;
};

/** `/o/<orgId>/settings/apps/<provider>`: the organization's own OAuth
 *  app for one app. */
export const orgAppPath = (orgId: string, provider: string): string =>
  `${screenPath(orgId, "settings/apps")}/${seg(provider)}`;

/** `/o/<orgId>/i/<itemId>`. */
export const itemPath = (orgId: string, itemId: string): string =>
  `/o/${seg(orgId)}/i/${seg(itemId)}`;

/** `/o/<orgId>/settings/shared-items`, with `?cursor=` for a later page of
 *  the list (the API's `nextCursor`). */
export const sharedItemsPath = (
  orgId: string,
  { cursor }: { cursor?: string | null } = {},
): string => {
  const base = screenPath(orgId, "settings/shared-items");
  return cursor
    ? `${base}?${new URLSearchParams({ cursor }).toString()}`
    : base;
};

/** `/o/<orgId>/settings/shared-items/<itemId>`: one shared item, with the
 *  search (`?q=`) and the page (`?cursor=`) of the vaults it is shared
 *  with. Both are left out when empty. */
export const sharedItemPath = (
  orgId: string,
  itemId: string,
  { q, cursor }: { q?: string; cursor?: string | null } = {},
): string => {
  const query = new URLSearchParams();
  if (q) query.set("q", q);
  if (cursor) query.set("cursor", cursor);
  const qs = query.toString();
  const base = `${sharedItemsPath(orgId)}/${seg(itemId)}`;
  return qs ? `${base}?${qs}` : base;
};

/** `/o/<orgId>/a/<agentId>`: an agent connected to a vault. Not the old
 *  `/w/` agent page, which `agentPagePath` builds. */
export const connectedAgentPath = (orgId: string, agentId: string): string =>
  `/o/${seg(orgId)}/a/${seg(agentId)}`;

/**
 * Where "go to this org" lands: the org switcher, every post-join /
 * post-create redirect, and the fallbacks that need SOME page
 * of the org. The 3.0 overview, `/o/<orgId>`, which turns away a person
 * who is not a member. One helper, so the landing moves for all of them at
 * once.
 */
export const orgHomePath = (orgId: string): string => screenPath(orgId);

/** The pages under `/w/<workspaceId>/`. `""` is the workspace root: the
 *  catch-all that sends an old address on to its vault. */
export type WorkspacePage =
  | ""
  | "agents"
  | "activity"
  | "connections"
  | "settings"
  | "settings/general"
  | "settings/install"
  | "settings/api-key";

export const workspacePath = (
  workspaceId: string,
  page: WorkspacePage = "",
): string =>
  page === "" ? `/w/${seg(workspaceId)}` : `/w/${seg(workspaceId)}/${page}`;

/**
 * `/w/<workspaceId>/agents/<agentId>[/<section>]`, addressed by ids rather
 * than by the current pathname (contrast `agentSectionPath`, which derives
 * the workspace from the URL the caller is on). `section` is one of our own
 * literals (`AgentSection.section`), never user input; `""` is the index,
 * which redirects to the agent's first section.
 */
export const agentPagePath = (
  workspaceId: string,
  agentId: string,
  section = "",
): string => {
  const base = `${workspacePath(workspaceId, "agents")}/${seg(agentId)}`;
  return section === "" ? base : `${base}/${section}`;
};

/** `/w/<workspaceId>/agents/<agentId>[/<section>]` — the agent page and the
 *  section under it. */
const AGENT_PAGE_RE = /^\/w\/[^/]+\/agents\/([^/]+)(?:\/([^/]*))?/;

export interface AgentPageMatch {
  agentId: string;
  /** The section under the agent page; `""` is the index (it redirects). */
  section: string;
}

/**
 * Read an agent-page URL. One matcher, because several surfaces need the
 * same two facts (the dashboard chrome: is this the full-height agent page?
 * the sidebar and rail: which agent, which section?), and hand-rolled
 * copies of this shape drifted apart the last time they existed.
 */
export const matchAgentPage = (pathname: string): AgentPageMatch | null => {
  const [, agentId, section] = pathname.match(AGENT_PAGE_RE) ?? [];
  return agentId === undefined ? null : { agentId, section: section ?? "" };
};

/**
 * Whether `pathname` is inside an agent's own page. The one workspace surface
 * that owns its full height and scroll (its sections bring their own
 * `SectionShell`), so the dashboard chrome hands the whole detail subtree its frame.
 */
export const isAgentPagePath = (pathname: string): boolean =>
  matchAgentPage(pathname) !== null;

/**
 * Prefix an absolute dashboard path with `/w/<workspaceId>` from the current
 * pathname. Used by shared dashboard components (connections tabs, settings
 * panes, app detail) so a "Secrets" tab click inside `/w/<id>/connections`
 * resolves to `/w/<id>/connections/secrets`.
 *
 * The whole dashboard is org-scoped — a bare `/agents`-style path 404s
 * everywhere — so outside a workspace scope this degrades to the org's workspaces
 * list (or home when even the org is unknown) instead of returning the bare
 * `targetPath`. Callers rendered on org-level pages should pass explicit
 * org-scoped hrefs rather than rely on this degradation.
 */
export const withWorkspacePrefix = (
  currentPathname: string,
  targetPath: string,
): string => {
  const match = currentPathname.match(WORKSPACE_PATH_RE);
  if (match) return `/w/${match[1]}${targetPath}`;
  const orgId = currentPathname.match(ORG_PATH_RE)?.[1];
  return orgId ? orgHomePath(orgId) : "/";
};

/** The agent detail page. Agents are workspace-scoped
 * (`/w/<workspaceId>/agents/<id>`), so this only resolves fully inside a
 * workspace scope — elsewhere it degrades like `withWorkspacePrefix`. The id is
 * percent-encoded: ids normally come from our API, but a crafted value would
 * otherwise splice extra path segments into the link. */
export const agentPath = (currentPathname: string, agentId: string): string =>
  withWorkspacePrefix(
    currentPathname,
    `/agents/${encodeURIComponent(agentId)}`,
  );

/** A section of the agent page (`/connections`, `/settings`). `section` is
 * one of our own literals, never user input; `""` is the index, which
 * redirects to the agent's first section. */
export const agentSectionPath = (
  currentPathname: string,
  agentId: string,
  section: string,
): string => {
  const base = agentPath(currentPathname, agentId);
  return section === "" ? base : `${base}/${section}`;
};

/** The last-visited org, written client-side on org pages and read by the
 * server's default-org resolution. One definition so writer and reader
 * can't drift. */
export const DEFAULT_ORG_COOKIE = "onecli-default-org";

/**
 * Where an org-scope connections link goes: organization credentials have
 * no screen, so the vaults list.
 */
export const orgConnectionsPath = (orgId: string): string =>
  screenPath(orgId, "vaults");

/**
 * Resolve a path inside the connections section, scoped to the current page.
 * Single source of truth so callers never hardcode a bare `/connections...`
 * path (which 404s everywhere on the org-scoped surface).
 *
 * - Workspace page: `/w/<id>/connections{sub}`            (derived from `pathname`)
 * - Org page:     `<basePath>{sub}` when given, else
 *                 `/org/<id>/settings/global-connections{sub}`   (derived from `pathname`)
 *
 * `sub` is the path under the connections root, e.g. "" (root),
 * `/apps/<provider>`, or `/vaults/<provider>`.
 */
export const connectionsPath = (
  { pathname, basePath }: { pathname: string; basePath?: string },
  sub = "",
): string => {
  if (basePath) return `${basePath}${sub}`;
  const workspaceMatch = pathname.match(WORKSPACE_PATH_RE);
  if (workspaceMatch) return `/w/${workspaceMatch[1]}/connections${sub}`;
  const orgId = pathname.match(ORG_PATH_RE)?.[1];
  if (orgId) return `${orgConnectionsPath(orgId)}${sub}`;
  return "/";
};
