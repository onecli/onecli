import { db } from "@onecli/db";
import { agentGateway, agentProxyUrlFor } from "../lib/agent-gateway";
import type { AgentGateway } from "../lib/agent-gateway";
import { flushGatewayCache } from "../lib/gateway-invalidate";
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
import type { ServicePermissions, ToolClass } from "./permission-service";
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
 * What the vault's permissions let a session do with one service. `allow`
 * and `ask` both count as usable, and `ask` sets `needsApproval`. A
 * permission that is not set, or is `never`, allows nothing here.
 */
export const allowsOf = (
  permissions: ServicePermissions,
): { allows: ToolClass[]; needsApproval: boolean } => {
  if (permissions.tools.length === 0) {
    const usable =
      permissions.service === "allow" || permissions.service === "ask";
    return {
      allows: usable ? [...TOOL_CLASSES] : [],
      needsApproval: permissions.service === "ask",
    };
  }
  const usable = permissions.tools.filter(
    (t) => t.level === "allow" || t.level === "ask",
  );
  return {
    allows: TOOL_CLASSES.filter((cls) => usable.some((t) => t.class === cls)),
    needsApproval: usable.some((t) => t.level === "ask"),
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
  ...allowsOf(service.permissions),
  state: stateOf(service.view.state),
  example: exampleFor(service.view.hosts, gateway),
  createdAt: service.view.createdAt,
});

/**
 * What the session may use, newest first, `take` at most: the services it
 * was given that its vault still has, its own and the ones shared with it.
 * A service of the vault that the session was not given is not listed. A
 * paired password manager is not a service and is never listed here.
 *
 * Read by the ids the session was given, under the vault list's own fence
 * and in its order, so the cost follows what the session has and not what
 * the vault has.
 */
export const listAgentSessionServices = async (
  principal: AgentSessionPrincipal,
  page: { after: ServicePosition | null; take: number },
): Promise<SessionOwnService[]> => {
  const { sessionId, organizationId, vaultId } = principal;
  const given = await db.agentSessionAccess.findMany({
    where: {
      sessionId,
      organizationId,
      session: { vaultId, organizationId },
      externalSourceId: null,
    },
    select: { secretId: true, appConnectionId: true },
  });
  const ids = (key: "secretId" | "appConnectionId") =>
    given.map((row) => row[key]).filter((id): id is string => id !== null);
  const only = {
    secretIds: ids("secretId"),
    connectionIds: ids("appConnectionId"),
  };
  if (only.secretIds.length + only.connectionIds.length === 0) return [];
  const gateway = agentGateway();
  const services = await readUsableServices(
    organizationId,
    vaultId,
    page,
    only,
  );
  return services.map((service) => toOwnService(service, gateway));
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
