import { RECORD_ID_RE } from "@onecli/api/lib/record-id";
import {
  appConnectPath,
  servicePath,
  sessionPath,
  vaultConnectPath,
  vaultPath,
} from "@/lib/navigation";

/**
 * The short link `/v/<vaultId>`, with at most one query. The gateway and
 * the API print it, and it does not name its organization, so the lookup
 * below asks `/v2` for it, in the browser, with the person's own session.
 *
 * Everything here is pure: the caller passes the `/v2` reads in. An id
 * read from the link is only ever a question put to the API. The address
 * the link goes to is built from the ids the API answered with. An unknown
 * query, or an id the person cannot see, opens the vault's Overview: the
 * link never says what exists.
 */

/** An app id as the registry writes it: lower case words joined by `-`. */
const APP_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A host name: labels of letters, digits and `-`, joined by dots, with an
 *  optional port. Never a path, a scheme or a space. */
const HOST_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{1,5})?$/i;

/** A GitHub organization's login. */
const GITHUB_ORG_RE = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;

/** What a short link asks for. The values are the link's, so untrusted. */
export type VaultLinkAsk =
  | { kind: "overview" }
  /** `?add=<app id>`, with GitHub's `org_access=<org>` when it has one.
   *  `session`: the agent session that asked, when the link names it.
   *  `another` (`another=1`): one more account, beside any the vault has. */
  | {
      kind: "add_app";
      app: string;
      another: boolean;
      orgAccess: string | null;
      session: string | null;
    }
  /** `?add=<host>`: the custom key form, the host filled in. `session` as
   *  for an app. */
  | { kind: "add_host"; host: string; session: string | null }
  | { kind: "session"; id: string }
  | { kind: "service"; id: string }
  | { kind: "reconnect"; id: string };

const idOf = (value: string | null): string | null =>
  value !== null && RECORD_ID_RE.test(value) ? value : null;

/**
 * Reads a short link's query. The first query of the table that is there
 * decides, in the table's order. One that does not read as it should, and
 * any other query, is the Overview. Beside an `add`, `session` is not a
 * second ask: it names the agent session the app or the key is for.
 */
export const readVaultLink = (
  params: Pick<URLSearchParams, "get">,
): VaultLinkAsk => {
  const add = params.get("add");
  if (add !== null) {
    const session = idOf(params.get("session"));
    if (APP_ID_RE.test(add)) {
      const org = params.get("org_access");
      const orgAccess =
        add === "github" && org !== null && GITHUB_ORG_RE.test(org)
          ? org
          : null;
      const another = params.get("another") === "1";
      return { kind: "add_app", app: add, another, orgAccess, session };
    }
    if (HOST_RE.test(add)) return { kind: "add_host", host: add, session };
    return { kind: "overview" };
  }
  for (const kind of ["session", "service", "reconnect"] as const) {
    const value = params.get(kind);
    if (value === null) continue;
    const id = idOf(value);
    return id === null ? { kind: "overview" } : { kind, id };
  }
  return { kind: "overview" };
};

/**
 * `ask` as a short link's query, in one fixed form, or "" for the
 * Overview. What a parked return is rebuilt from, so nothing else of the
 * address it came with survives.
 */
export const vaultLinkQuery = (ask: VaultLinkAsk): string => {
  switch (ask.kind) {
    case "overview":
      return "";
    case "add_app":
      return new URLSearchParams({
        add: ask.app,
        ...(ask.another && { another: "1" }),
        ...(ask.orgAccess !== null && { org_access: ask.orgAccess }),
        ...(ask.session !== null && { session: ask.session }),
      }).toString();
    case "add_host":
      return new URLSearchParams({
        add: ask.host,
        ...(ask.session !== null && { session: ask.session }),
      }).toString();
    default:
      return new URLSearchParams({ [ask.kind]: ask.id }).toString();
  }
};

/** A session or a service as `/v2` answered: its id and its vault's, and
 *  for a service its app (null: a key). Null: refused, missing, or the
 *  read failed. */
export interface OwnedAnswer {
  id: string;
  vaultId: string;
  app?: string | null;
}

/** A vault as `/v2` answered for a link: where it is, and its name. */
export interface LinkedVault {
  orgId: string;
  vaultId: string;
  name: string;
}

/** The `/v2` reads the lookup needs, sent with the person's session. */
export interface VaultLinkReads {
  /** `GET /v2/me`: the ids of the person's organizations, the active one
   *  named. Null when the call was refused or failed. */
  me: () => Promise<{
    organizationIds: readonly string[];
    activeOrganizationId: string | null;
  } | null>;
  /** `GET /v2/vaults/{id}` in one organization: the status, and the
   *  vault's id and name as the API returned them on a 200. */
  vault: (
    vaultId: string,
    orgId: string,
  ) => Promise<{ status: number; id?: string; name?: string }>;
  /** `GET /v2/agent-sessions/{id}` in one organization. */
  session: (sessionId: string, orgId: string) => Promise<OwnedAnswer | null>;
  /** `GET /v2/services/{id}` in one organization. */
  service: (serviceId: string, orgId: string) => Promise<OwnedAnswer | null>;
}

export type VaultLinkTarget =
  | { kind: "go"; href: string }
  /** A connect (`?add=`) whose vault no organization of the person
   *  answered for: the person picks the vault, then the connect goes on.
   *  It says nothing of the vault the link named. */
  | { kind: "pick"; ask: ConnectAsk }
  /** No organization of the person answered for the vault, or a read
   *  failed. One picture for both. */
  | { kind: "not_found" };

/** A link that adds to a vault: an app, or a key for a host. */
export type ConnectAsk = Extract<
  VaultLinkAsk,
  { kind: "add_app" | "add_host" }
>;

/** Whether `ask` adds something (and so opens a connect, full page). A
 *  GitHub organization's refusal has its own steps in the vault. */
const isConnectAsk = (ask: VaultLinkAsk): ask is ConnectAsk =>
  ask.kind === "add_host" || (ask.kind === "add_app" && ask.orgAccess === null);

/**
 * Which of the person's organizations holds the vault. `/v2` decides: a
 * vault the person cannot use answers 404 in every organization, the same
 * as one that does not exist.
 *
 * At most one read per organization of the person, the active one first.
 * A read that fails or answers anything but 200, 403 or 404 ends the
 * lookup at once: no retry and no further read.
 */
export const findLinkedVault = async (
  askedVaultId: string,
  reads: Pick<VaultLinkReads, "me" | "vault">,
): Promise<LinkedVault | null> => {
  const me = await reads.me();
  if (me === null) return null;
  const ordered = [
    ...new Set([me.activeOrganizationId, ...me.organizationIds]),
  ].filter(
    (id): id is string => id !== null && me.organizationIds.includes(id),
  );
  for (const orgId of ordered) {
    const answer = await reads.vault(askedVaultId, orgId);
    if (answer.status === 200) {
      // A 200 with no id is not an answer a link can be built from.
      return answer.id
        ? { orgId, vaultId: answer.id, name: answer.name ?? "" }
        : null;
    }
    if (answer.status !== 403 && answer.status !== 404) return null;
  }
  return null;
};

const withQuery = (path: string, query: Record<string, string>): string =>
  `${path}?${new URLSearchParams(query)}`;

/**
 * Where a short link goes. The vault first: in none of the person's
 * organizations, the answer is not found (or, for a connect, the pick).
 * Then the query: what it names must be in that vault, as the API says, or
 * the link opens the Overview. A connect opens the vault's connect page,
 * full page and outside the dashboard, and a reconnect of an app the app's
 * own connect window.
 */
export const resolveVaultLink = async (
  askedVaultId: string,
  ask: VaultLinkAsk,
  reads: VaultLinkReads,
): Promise<VaultLinkTarget> => {
  try {
    const found = await findLinkedVault(askedVaultId, reads);
    if (found === null)
      return isConnectAsk(ask) ? { kind: "pick", ask } : { kind: "not_found" };
    const { orgId, vaultId } = found;
    const overview = vaultPath(orgId, vaultId);
    const go = (href: string): VaultLinkTarget => ({ kind: "go", href });
    /** `answer`, when it is in this vault. */
    const here = (answer: OwnedAnswer | null): OwnedAnswer | null =>
      answer !== null && answer.vaultId === vaultId ? answer : null;

    switch (ask.kind) {
      case "overview":
        return go(overview);
      case "add_app":
        // GitHub's organization access is steps in the vault, not a connect.
        if (ask.orgAccess !== null)
          return go(
            withQuery(vaultPath(orgId, vaultId, "services"), {
              add: ask.app,
              org_access: ask.orgAccess,
            }),
          );
        return go(vaultConnectPath(orgId, vaultId, vaultLinkQuery(ask)));
      case "add_host":
        return go(vaultConnectPath(orgId, vaultId, vaultLinkQuery(ask)));
      case "session": {
        const session = here(await reads.session(ask.id, orgId));
        return go(session ? sessionPath(orgId, vaultId, session.id) : overview);
      }
      case "service": {
        const service = here(await reads.service(ask.id, orgId));
        // With what agents may do with it open: what the link is for.
        return go(
          service
            ? servicePath(orgId, vaultId, service.id, { tab: "permissions" })
            : overview,
        );
      }
      case "reconnect": {
        const service = here(await reads.service(ask.id, orgId));
        if (service === null) return go(overview);
        // An app's account signs in again in its own connect window. The
        // app is the API's answer, and only an app id's shape is taken.
        const app = service.app ?? null;
        return go(
          app !== null && APP_ID_RE.test(app)
            ? appConnectPath(app, {
                connectionId: service.id,
                vaultId,
                settingsOrgId: orgId,
                now: true,
              })
            : servicePath(orgId, vaultId, service.id, { reconnect: true }),
        );
      }
    }
  } catch {
    return { kind: "not_found" };
  }
};

/** The vault and the session an approve link opens, as the API answered. */
export interface ApproveLinkTarget {
  orgId: string;
  vaultId: string;
  sessionId: string;
}

/** `GET /v2/agent-sessions/{id}` in one organization, answering whatever
 *  the page shows of the session, so the page asks for it once. */
type SessionRead<S extends OwnedAnswer> = (
  sessionId: string,
  orgId: string,
) => Promise<S | null>;

/** The `/v2` reads of an approve link. */
interface ApproveLinkReads<S extends OwnedAnswer> extends Pick<
  VaultLinkReads,
  "me" | "vault"
> {
  session: SessionRead<S>;
}

/**
 * The session an address names, when it is in the vault `found`, as the API
 * says of it. Null for one that is missing or in another vault, and for an
 * id that does not read as one of ours (never sent). It comes back as it
 * was read.
 */
export const sessionInVault = async <S extends OwnedAnswer>(
  { orgId, vaultId }: Pick<LinkedVault, "orgId" | "vaultId">,
  askedSessionId: string,
  read: SessionRead<S>,
): Promise<(ApproveLinkTarget & { session: S }) | null> => {
  if (idOf(askedSessionId) === null) return null;
  const session = await read(askedSessionId, orgId);
  if (session === null || session.vaultId !== vaultId) return null;
  return { orgId, vaultId, sessionId: session.id, session };
};

/**
 * What the link `/approve/<vaultId>/<sessionId>` opens: the organization
 * of the person that holds the vault, and the session, when it is in that
 * vault. Null for everything else, with no word on which: a vault in none
 * of the person's organizations, a session that is missing or in another
 * vault, an id that does not read as one of ours (never sent), and a read
 * that failed.
 */
export const resolveApproveLink = async <S extends OwnedAnswer>(
  askedVaultId: string,
  askedSessionId: string,
  reads: ApproveLinkReads<S>,
): Promise<(ApproveLinkTarget & { session: S }) | null> => {
  if (idOf(askedVaultId) === null || idOf(askedSessionId) === null) return null;
  try {
    const found = await findLinkedVault(askedVaultId, reads);
    if (found === null) return null;
    return await sessionInVault(found, askedSessionId, reads.session);
  } catch {
    return null;
  }
};
