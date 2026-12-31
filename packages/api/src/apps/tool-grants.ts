// Which of an app's tools a connection cannot use, because it does not hold
// the permission the tool needs.
//
// A consent screen (Google's in particular) lets the person untick single
// permissions, and a key is given its own at its app. The connection is made
// anyway, and the provider then refuses every call that needs a permission
// it does not hold. The dashboard uses this to show only the tools a
// connection can use.
//
// It decides what is SHOWN, never what is enforced: the vault's permission
// rules are not read or changed here, and the gateway does not ask.
//
// Pure (the app registry and catalogs only, no DB, crypto, or service
// imports).

import {
  describeScopes,
  grantedScopesOf,
  keyGrantOf,
  missingPermissions,
  permissionsOf,
  scopeCovers,
  setAtProvider,
  type MissingPermission,
} from "./missing-permissions";
import { getApp } from "./registry";
import {
  TOOL_CLASSES,
  sameRequestTools,
  toolClassesOf,
  type ToolClass,
} from "./tool-classes";
import type { AnyOf, Needs, ToolScopes } from "./tool-scopes";

/**
 * The rules `provider` gives for its tools (`ToolScopes`). Undefined for an
 * app whose tools go by their class alone (`byClass`).
 */
export const toolScopesOf = (provider: string): ToolScopes | undefined => {
  const method = getApp(provider)?.connectionMethod;
  return method?.type === "oauth"
    ? method.toolScopes
    : method?.grant?.toolScopes;
};

/**
 * Whether a grant can use the tools of each class, from what the app says
 * each of its permissions is for (`access`). Careful on purpose: a class is
 * out only when the grant clearly cannot do it.
 * - Writes: out when the app asks for write permissions and none was given.
 * - Reads: out when nothing the app asks for was given. A write permission
 *   usually reads too, so one of those keeps the reads.
 */
const byClass = (
  provider: string,
  missing: ReadonlySet<string>,
): Record<ToolClass, boolean> => {
  const writes = new Set(
    permissionsOf(provider)
      .filter((p) => p.access === "write")
      .map((p) => p.scope),
  );
  const asked = describeScopes(provider, () => true).map((p) => p.scope);
  const given = asked.filter((scope) => !missing.has(scope));
  const askedWrites = asked.filter((scope) => writes.has(scope));
  return {
    read: given.length > 0,
    write:
      askedWrites.length === 0
        ? given.length > 0
        : askedWrites.some((scope) => !missing.has(scope)),
  };
};

/**
 * The tools of `provider` a connection holding `grantedScopes` cannot use.
 * Empty when nothing is missing, and when the grant is not known (a
 * provider that reports no scopes, a key whose app was not asked): nothing
 * can be concluded, so every tool is usable.
 */
export const unusableTools = (
  provider: string,
  grantedScopes: readonly string[] | null | undefined,
): Set<string> => {
  const missing = new Set(
    missingPermissions(provider, grantedScopes).map((p) => p.scope),
  );
  const out = new Set<string>();
  if (missing.size === 0) return out;
  const granted = grantedScopesOf(grantedScopes);
  const holdsAny = (scopes: AnyOf) =>
    scopes.some((wanted) => granted.some((g) => scopeCovers(g, wanted)));
  const holds = (needs: Needs) =>
    "all" in needs ? needs.all.every(holdsAny) : holdsAny(needs);
  const own = toolScopesOf(provider);
  const classes = byClass(provider, missing);
  for (const [tool, cls] of toolClassesOf(provider)) {
    const needs = own?.tools?.[tool] ?? own?.[cls];
    if (needs ? !holds(needs) : !classes[cls]) out.add(tool);
  }
  return out;
};

/**
 * The tools of `provider` to leave out of a connection's list: the ones
 * it cannot use (`unusableTools`), but for a tool that is the same request
 * to the gateway as one it can use. The level set on such a tool still
 * decides the usable one's requests, so it stays in sight where it can be
 * read and changed.
 */
export const ungrantedTools = (
  provider: string,
  grantedScopes: readonly string[] | null | undefined,
): ReadonlySet<string> =>
  ungrantedAmong(provider, unusableTools(provider, grantedScopes));

/** `ungrantedTools`, from the tools the connection cannot use. */
export const ungrantedAmong = (
  provider: string,
  unusable: ReadonlySet<string>,
): ReadonlySet<string> => {
  if (unusable.size === 0) return unusable;
  const same = sameRequestTools(provider);
  return new Set(
    [...unusable].filter(
      (tool) => !(same.get(tool) ?? []).some((other) => !unusable.has(other)),
    ),
  );
};

/**
 * Whether what the app's permissions leave out is known to be refused: a
 * sign-in gives nothing beyond the scopes it asks for, and an app given a
 * key says so itself (`permissionsAreAll`). Not for an app set up at its
 * provider, which can hold a scope no tool here needs.
 */
const permissionsAreAll = (provider: string): boolean =>
  getApp(provider)?.connectionMethod.type === "oauth"
    ? !setAtProvider(provider)
    : keyGrantOf(provider)?.permissionsAreAll === true;

/**
 * The classes a connection can do nothing of, its other requests included:
 * both when it can use no tool (but never for an app set up at its provider:
 * a permission it holds lets a request through, whether a tool here needs
 * that permission or not), and reads or writes alone when it can use
 * none of the tools of that class and no permission could let another
 * request of it through. A class is what a request does, not its method: a
 * connection that cannot write can still read with a POST.
 */
export const ungrantedClasses = (
  provider: string,
  grantedScopes: readonly string[] | null | undefined,
): ToolClass[] => {
  if (setAtProvider(provider)) return [];
  const ungranted = ungrantedTools(provider, grantedScopes);
  if (ungranted.size === 0) return [];
  const tools = [...toolClassesOf(provider)];
  if (tools.every(([tool]) => ungranted.has(tool))) return [...TOOL_CLASSES];
  if (!permissionsAreAll(provider)) return [];
  return TOOL_CLASSES.filter((cls) => {
    const own = tools.filter(([, toolClass]) => toolClass === cls);
    return own.length > 0 && own.every(([tool]) => ungranted.has(tool));
  });
};

/** A permission the connection lacks, with the tools it would add. */
export interface MissingPermissionTools extends MissingPermission {
  /**
   * The tools the connection cannot use now and needs this permission for,
   * in catalog order: it could use them with this permission alone, or
   * could not without it whatever else it is given. So a tool that works
   * with either of two missing permissions is under both, and so is one
   * that needs both at once. Empty when no tool waits on it, and for an app
   * whose tools are not matched to its permissions one by one
   * (`toolScopesOf`): which of them a tool waits on is then not known, only
   * that it is not usable (`ungrantedTools`).
   */
  tools: string[];
}

/**
 * The permissions a grant lacks (`missingPermissions`), each with the tools
 * it would add: what the person gets for giving it. Worked out by asking
 * `unusableTools` again with the permission added, and with every other
 * missing one added in its place, so the two can never say different
 * things. By what can be used, not by what is listed: a tool that stays
 * listed for the level it shares is still named under what it waits on.
 */
export const missingPermissionTools = (
  provider: string,
  grantedScopes: readonly string[] | null | undefined,
): MissingPermissionTools[] => {
  const missing = missingPermissions(provider, grantedScopes);
  if (missing.length === 0) return [];
  // By class, any write permission would seem to add every tool that
  // writes: true of none of them alone, so nothing is said.
  if (!toolScopesOf(provider))
    return missing.map((permission) => ({ ...permission, tools: [] }));
  const now = unusableTools(provider, grantedScopes);
  const granted = grantedScopesOf(grantedScopes);
  const others = (scope: string) =>
    missing.filter((p) => p.scope !== scope).map((p) => p.scope);
  // A permission the provider gives others with: giving it adds theirs too.
  const includes = keyGrantOf(provider)?.includes;
  const each = missing.map((permission) => {
    const withIt = unusableTools(provider, [
      ...granted,
      permission.scope,
      ...(includes?.[permission.scope] ?? []),
    ]);
    const withoutIt = unusableTools(provider, [
      ...granted,
      ...others(permission.scope),
    ]);
    return {
      ...permission,
      tools: [...now].filter(
        (tool) => !withIt.has(tool) || withoutIt.has(tool),
      ),
    };
  });
  // Set on the app at the provider: the grant can hold another form of a
  // permission (an older or wider one), or lack one no tool is for. Only
  // what a tool waits on is missing.
  return setAtProvider(provider)
    ? each.filter((permission) => permission.tools.length > 0)
    : each;
};

/**
 * The permissions to tell the person a connection lacks: its row's mark,
 * the note over its tools, and the words after a sign-in all read this, so
 * they never disagree.
 */
export const reportedMissingPermissions = (
  provider: string,
  grantedScopes: readonly string[] | null | undefined,
): MissingPermission[] =>
  missingPermissionTools(provider, grantedScopes).map(
    ({ scope, name, description }) => ({ scope, name, description }),
  );

/**
 * Adds the partial-grant warning to an OAuth callback's success redirect: the
 * scope ids the user didn't grant (`missing`, public and app-defined; the page
 * resolves them against the app's own list), whether that leaves nothing an
 * agent can use (`nothing`), plus what "Try again" needs to
 * re-authenticate the SAME connection: its id (`connectionId`, the popup's
 * existing "re-authenticate this connection" param) and the scope it lives in
 * (`vaultId` or `orgId` on the address, the names the connect window reads;
 * the page is outside both, so it can't read them from its own path). Shared
 * by the workspace and org callbacks; the authorize leg re-checks the
 * caller's access to that scope and connection.
 */
export const setPartialGrantParams = (
  params: URLSearchParams,
  provider: string,
  grantedScopes: readonly string[],
  retry: {
    connectionId: string;
    scope: { workspaceId: string } | { orgId: string };
  },
): void => {
  const missing = reportedMissingPermissions(provider, grantedScopes);
  if (missing.length === 0) return;
  params.set("missing", missing.map((p) => p.scope).join(" "));
  // Where only what a tool waits on is reported, the grant can lack more
  // than that. The page shows the rest of what the app describes as
  // allowed, so it is told what else is not held.
  const said = new Set(missing.map((p) => p.scope));
  const unheld = missingPermissions(provider, grantedScopes)
    .map((p) => p.scope)
    .filter((scope) => !said.has(scope));
  if (unheld.length > 0) params.set("unheld", unheld.join(" "));
  // As the connection's summary says it. An empty "allowed" list does not:
  // a tool can work by a scope the app does not describe.
  if (ungrantedClasses(provider, grantedScopes).length === TOOL_CLASSES.length)
    params.set("nothing", "1");
  params.set("connectionId", retry.connectionId);
  if ("workspaceId" in retry.scope) {
    // The window's name for the vault is `vaultId`. It reads no other.
    params.set("vaultId", retry.scope.workspaceId);
  } else {
    params.set("orgId", retry.scope.orgId);
  }
};
