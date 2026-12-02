import { ORG_PATH_RE, WORKSPACE_PATH_RE } from "@/lib/navigation";

/**
 * The organization a read or a write belongs to, as the page's address
 * names it (`/o/<id>`, `/org/<id>`), and the workspace of an old `/w/<id>`
 * page. Query keys carry it, and the API client sends it as
 * `X-Organization-Id` / `X-Workspace-Id`.
 */
export interface ApiScope {
  readonly organizationId?: string;
  readonly workspaceId?: string;
}

/** A page whose address names no organization (`/account`, sign-in). */
export const NO_SCOPE: ApiScope = {};

/** The scope `pathname` names. Null (outside the app router): none. */
export const apiScopeOf = (pathname: string | null): ApiScope => ({
  organizationId: pathname?.match(ORG_PATH_RE)?.[1],
  workspaceId: pathname?.match(WORKSPACE_PATH_RE)?.[1],
});

let committed: ApiScope | null = null;

/**
 * The scope of the screen on display: the page React last committed, as
 * `ApiScopeProvider` records it. Requests follow it rather than
 * `window.location`, because the address can be ahead of the screen: Back
 * and Forward change it before the page they lead to has rendered, and a
 * read the old page starts meanwhile (a poll) must still ask for the old
 * page's organization, which is what its cache key names. Before the first
 * commit the address is all there is, and then the two agree.
 */
export const committedApiScope = (): ApiScope => {
  if (committed) return committed;
  if (typeof window === "undefined") return NO_SCOPE;
  return apiScopeOf(window.location.pathname);
};

/** Records the committed screen's scope (null: no provider mounted). */
export const commitApiScope = (scope: ApiScope | null): void => {
  committed = scope;
};
