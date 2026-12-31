import { db } from "@onecli/db";
import { getAppPermissionDefinition } from "../apps/app-permissions";
import { agentGateway, agentProxyUrlFor } from "../lib/agent-gateway";
import type { AgentGateway } from "../lib/agent-gateway";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { decodeCursor, toPage } from "../lib/openapi/cursor";
import type { PageQuery } from "../lib/openapi/cursor";
import type { AgentSessionPrincipal } from "./agent-session-auth";
import { endSessionInTx } from "./agent-session-end";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  writeSystemAuditRowOrThrow,
} from "./audit-service";
import { ServiceError } from "./errors";
import { TOOL_CLASSES } from "./permission-service";
import type {
  PermissionLevel,
  ServicePermissions,
  ToolClass,
  ToolPermission,
} from "./permission-service";
import { readUsableServices } from "./service-service";
import type {
  ServiceKind,
  ServicePosition,
  ServiceState,
  ServiceWithPermissions,
} from "./service-service";
import { shownVaultName } from "./vault-service";

/**
 * What an agent session may read and do about itself with its own token:
 * who it is, the services it was given with what each allows, and ending
 * itself.
 *
 * Every read here takes the organization, the vault and the session from
 * the checked token (`AgentSessionPrincipal`) and from nowhere else.
 * Nothing a caller sends picks a vault or a session. Never a value: the
 * service read loads no value column (`service-service.ts`), and nothing
 * here adds one. Never the token or its hash.
 */

/** The name the session's token goes by in the example call. */
export const AGENT_TOKEN_VARIABLE = "ONECLI_AGENT_TOKEN";

/** The audit row's `systemActor` when a session ended itself. */
export const SESSION_SYSTEM_ACTOR = "agent-session";

export interface AgentSessionSelf {
  id: string;
  name: string;
  vault: { id: string; name: string };
  expiresAt: Date | null;
  gateway: AgentGateway;
}

const gone = () => new ServiceError("NOT_FOUND", "This agent session is gone.");

/**
 * The session with its vault, in one read fenced by the token's vault and
 * organization.
 */
export const getAgentSessionSelf = async (
  principal: AgentSessionPrincipal,
): Promise<AgentSessionSelf> => {
  const { sessionId, organizationId, vaultId } = principal;
  const session = await db.agentSession.findFirst({
    where: {
      id: sessionId,
      organizationId,
      vaultId,
      vault: { organizationId },
    },
    select: {
      id: true,
      name: true,
      vault: { select: { id: true, name: true, slug: true } },
    },
  });
  if (!session) throw gone();
  return {
    id: session.id,
    name: session.name,
    vault: { id: session.vault.id, name: shownVaultName(session.vault) },
    expiresAt: principal.expiresAt,
    gateway: agentGateway(),
  };
};

export type SessionServiceState = "working" | "needs_reconnecting";

export interface SessionOwnService {
  id: string;
  kind: ServiceKind;
  name: string;
  app: string | null;
  hosts: string[];
  /** What the session may do with the service. Empty: nothing. */
  allows: ToolClass[];
  /** Some of what it allows waits for a person's approval. */
  needsApproval: boolean;
  state: SessionServiceState;
  /** A call through the gateway. null: the service names no single host. */
  example: string | null;
  createdAt: Date;
}

/** A service that is not ready must be connected again before it works. */
const stateOf = (state: ServiceState): SessionServiceState =>
  state === "ready" ? "working" : "needs_reconnecting";

/**
 * What the vault's permissions let a session do with one service: with its
 * tools, and with a request that is none of them (other reads, other
 * writes). `allow` and `ask` both count as usable, and `ask` sets
 * `needsApproval`. A permission that is not set, or is `never`, allows
 * nothing here, and neither does a tool the connection holds no permission
 * for: the app refuses it. A connection given no permission to write does
 * not write at all, and reads alike (`ungranted`). It can still send a
 * request the other level decides, since some reads are a POST, so that
 * level's `ask` counts. `app` is the service's own, null for a key.
 */
export const allowsOf = (
  permissions: ServicePermissions,
  app: string | null,
): { allows: ToolClass[]; needsApproval: boolean } => {
  // Where the tools are every request the app can make, the other levels
  // decide nothing.
  const exhaustive =
    app !== null && getAppPermissionDefinition(app)?.exhaustive === true;
  const others: Pick<ToolPermission, "class" | "level">[] = exhaustive
    ? []
    : [
        { class: "read", level: permissions.otherReads },
        { class: "write", level: permissions.otherWrites },
      ];
  const usable = [
    ...permissions.tools
      .filter((tool) => tool.usable)
      .map((tool) => ({ class: tool.class, level: tool.meets })),
    ...others,
  ].filter(({ level }) => level === "allow" || level === "ask");
  const allows = TOOL_CLASSES.filter(
    (cls) =>
      !permissions.ungranted.includes(cls) &&
      usable.some((u) => u.class === cls),
  );
  return {
    allows,
    needsApproval: allows.length > 0 && usable.some((u) => u.level === "ask"),
  };
};

/** A plain host name, with an optional port. Never a pattern. */
const PLAIN_HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/i;

/**
 * A ready call to the service's first plain host, through the gateway as a
 * proxy. The token is named by its variable and never written out. null
 * when no host of the service is a single plain host.
 */
export const exampleFor = (
  hosts: string[],
  gateway: AgentGateway,
): string | null => {
  const host = hosts.find((h) => PLAIN_HOST.test(h));
  if (!host) return null;
  return `curl --proxy "${agentProxyUrlFor(gateway, AGENT_TOKEN_VARIABLE)}" https://${host}/`;
};

const toOwnService = (
  service: ServiceWithPermissions,
  gateway: AgentGateway,
): SessionOwnService => ({
  id: service.view.id,
  kind: service.view.kind,
  name: service.view.name,
  app: service.view.app,
  hosts: service.view.hosts,
  ...allowsOf(service.permissions, service.view.app),
  state: stateOf(service.view.state),
  example: exampleFor(service.view.hosts, gateway),
  createdAt: service.view.createdAt,
});

/**
 * The ids of what the session was given: all of it, the one service
 * `serviceId` names, or the accounts of one `app`. Nothing when the session
 * was not given what is named.
 */
const givenServiceIds = async (
  principal: AgentSessionPrincipal,
  { serviceId, app }: { serviceId?: string; app?: string } = {},
): Promise<{ secretIds: string[]; connectionIds: string[] }> => {
  const { sessionId, organizationId, vaultId } = principal;
  const given = await db.agentSessionAccess.findMany({
    where: {
      sessionId,
      organizationId,
      session: { vaultId, organizationId },
      ...(serviceId === undefined
        ? {}
        : { OR: [{ secretId: serviceId }, { appConnectionId: serviceId }] }),
      ...(app === undefined ? {} : { appConnection: { provider: app } }),
    },
    select: { secretId: true, appConnectionId: true },
  });
  const ids = (key: "secretId" | "appConnectionId") =>
    given.map((row) => row[key]).filter((id): id is string => id !== null);
  return { secretIds: ids("secretId"), connectionIds: ids("appConnectionId") };
};

/**
 * What the session may use, newest first, `take` at most: the services it
 * was given that its vault still has, its own and the ones shared with it.
 * A service of the vault that the session was not given is not listed. A
 * paired secret manager is not a service and is never listed here.
 *
 * Read by the ids the session was given, under the vault list's own fence
 * and in its order, so the cost follows what the session has and not what
 * the vault has.
 */
export const listAgentSessionServices = async (
  principal: AgentSessionPrincipal,
  page: { after: ServicePosition | null; take: number },
): Promise<SessionOwnService[]> => {
  const only = await givenServiceIds(principal);
  if (only.secretIds.length + only.connectionIds.length === 0) return [];
  const gateway = agentGateway();
  const services = await readUsableServices(
    principal.organizationId,
    principal.vaultId,
    page,
    only,
  );
  return services.map((service) => toOwnService(service, gateway));
};

/**
 * One page of what the session may use, with the cursor of the next. The
 * cursor is tied to this organization and this session, so one made for
 * another session's list is refused (`BAD_REQUEST`).
 */
export const pageAgentSessionServices = async (
  principal: AgentSessionPrincipal,
  query: PageQuery,
): Promise<{ data: SessionOwnService[]; nextCursor: string | null }> => {
  const scope = {
    list: "agent_session_services",
    organizationId: principal.organizationId,
    filters: { session: principal.sessionId },
  };
  const after = query.cursor ? decodeCursor(query.cursor, scope) : null;
  const rows = await listAgentSessionServices(principal, {
    after,
    take: query.limit + 1,
  });
  return toPage(rows, query, scope);
};

/** One account of an app that the session has. */
export type SessionAccount = Pick<SessionOwnService, "id" | "name" | "state">;

/**
 * Every account of one app that the session may use, newest first, under the
 * same fence as its list. Read by the app, so what else the session has
 * costs nothing.
 */
export const listAgentSessionAccounts = async (
  principal: AgentSessionPrincipal,
  app: string,
): Promise<SessionAccount[]> => {
  const only = await givenServiceIds(principal, { app });
  if (only.connectionIds.length === 0) return [];
  const accounts = await readUsableServices(
    principal.organizationId,
    principal.vaultId,
    { after: null, take: only.connectionIds.length },
    only,
  );
  return accounts.map(({ view }) => ({
    id: view.id,
    name: view.name,
    state: stateOf(view.state),
  }));
};

/** An action the session's connection can use. `granted` and `usable` would
 *  only ever be true here, and `fallsTo` is for whoever sets the levels: an
 *  agent is told none of them. Its `level` is the one a call meets
 *  (`ToolPermission.meets`). */
export type SessionAction = Omit<
  ToolPermission,
  "granted" | "usable" | "meets" | "fallsTo"
>;

/** A service of the session's, with what it may do there action by action. */
export interface SessionOwnServiceDetail extends SessionOwnService {
  /** A GET or HEAD that is none of the actions. null: not set. */
  otherReads: PermissionLevel | null;
  /** Any other call that is none of the actions. null: not set. */
  otherWrites: PermissionLevel | null;
  /**
   * The actions OneCLI knows for the service's app that the connection can
   * use, each with the vault's level for it. Empty for a key, and for an
   * app with no known actions.
   */
  actions: SessionAction[];
}

/**
 * One service the session was given, with the actions of its app. An id the
 * session was not given is `NOT_FOUND`, the same as one that does not
 * exist: a session learns nothing about the rest of its vault.
 *
 * An action is told by its name and its level, as the vault's own pages
 * show it. Where it is called (method, host, path) stays out: that mapping
 * is never in an answer (`apps/app-permissions/types.ts`).
 */
export const getAgentSessionService = async (
  principal: AgentSessionPrincipal,
  serviceId: string,
): Promise<SessionOwnServiceDetail> => {
  const only = await givenServiceIds(principal, { serviceId });
  const [service] =
    only.secretIds.length + only.connectionIds.length === 0
      ? []
      : await readUsableServices(
          principal.organizationId,
          principal.vaultId,
          { after: null, take: 1 },
          only,
        );
  if (!service) {
    throw new ServiceError("NOT_FOUND", "This session has no such service.");
  }
  return {
    ...toOwnService(service, agentGateway()),
    otherReads: service.permissions.otherReads,
    otherWrites: service.permissions.otherWrites,
    actions: service.permissions.tools
      .filter(({ usable }) => usable)
      .map(({ tool, name, description, class: cls, meets }) => ({
        tool,
        name,
        description,
        class: cls,
        level: meets,
      })),
  };
};

/**
 * The session ends itself. Its token stops at once: the gateway is told
 * after the commit. The audit row's actor is the session and it names no
 * person, as every system row. What started the session is in its
 * metadata, as an id.
 */
export const endOwnAgentSession = async (
  principal: AgentSessionPrincipal,
  now: Date = new Date(),
): Promise<void> => {
  const { sessionId, organizationId, vaultId } = principal;
  await db.$transaction(async (tx) => {
    const session = await tx.agentSession.findFirst({
      where: { id: sessionId, organizationId, vaultId },
      select: {
        name: true,
        startedByUserId: true,
        startedByIdentityId: true,
      },
    });
    if (!session) throw gone();
    const ended = await endSessionInTx(
      tx,
      { id: sessionId, organizationId, vaultId },
      null,
      now,
    );
    // Ended by another call since the token was checked: nothing to record.
    if (!ended) return;
    await writeSystemAuditRowOrThrow(
      tx,
      {
        organizationId,
        workspaceId: vaultId,
        action: AUDIT_ACTIONS.DELETE,
        resource: AUDIT_RESOURCES.AGENT_SESSION,
        status: AUDIT_STATUS.SUCCESS,
        source: AUDIT_SOURCE.API,
        metadata: {
          sessionId,
          name: session.name,
          vaultId,
          by: "session",
          startedByUserId: session.startedByUserId,
          startedByIdentityId: session.startedByIdentityId,
        },
      },
      SESSION_SYSTEM_ACTOR,
    );
  });
  await flushGatewayCache({ workspaceId: vaultId });
};
