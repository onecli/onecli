import { randomBytes } from "node:crypto";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { makeCredential } from "../lib/credentials";
import { getResourceHooks } from "../providers";
import {
  AUDIT_ACTIONS,
  AUDIT_SERVICES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  writeAuditRowOrThrow,
  writeServiceAuditRowOrThrow,
} from "./audit-service";
import type { ConnectTokenPrincipal } from "./connect-token-auth";
import { ServiceError } from "./errors";
import { requireAgentVault } from "./vault-agent-rule";

/**
 * Connecting an agent: one new agent on
 * one vault, with its own credential (`oc_agent_...`), shown once. Two
 * callers: the vault's connect token, and a person (a managing key with
 * `manage`, or their session). A sign-up the agent started is a third way
 * in: a signed-in person approved it, and the same code makes the agent.
 *
 * The credential reaches the gateway only. The row holds its hash. The
 * agent is attached to the vault's access record, so it draws from that
 * vault and nothing else. No token of the old kind is made.
 */

export const AGENT_RUNTIMES = ["docker", "linux", "macos", "windows"] as const;

/** Local-network suffixes a machine's host name carries, and nobody wants to read. */
const HOST_SUFFIX = /\.(local|lan|home|localdomain|internal|fritz\.box)$/i;

/**
 * A machine's host name as an agent's name, without a local-network
 * suffix. On a Mac the dashes are the spaces of the computer's name
 * ("Janes-MacBook-Pro.local" is "Janes MacBook Pro"), so they read as
 * spaces there. Anywhere else a dash is part of the name ("ip-10-0-0-12",
 * "build-box") and stays. An empty answer (a host name that was only a
 * suffix) gives back the host as it came.
 */
export const agentNameFromHost = (
  host: string,
  runtime: AgentRuntime,
): string => {
  const bare = host.trim().replace(HOST_SUFFIX, "");
  const name =
    runtime === "macos"
      ? bare.replace(/-+/g, " ").replace(/\s+/g, " ").trim()
      : bare;
  return name.length > 0 ? name : host.trim();
};
export type AgentRuntime = (typeof AGENT_RUNTIMES)[number];

/** An expiry is at least 5 minutes and at most 90 days ahead. */
export const MIN_AGENT_EXPIRY_MS = 5 * 60 * 1000;
export const MAX_AGENT_EXPIRY_MS = 90 * 24 * 60 * 60 * 1000;

export const MAX_AGENT_NAME_LENGTH = 64;

/** The audit row's `serviceActor` when a connect token made the agent. */
export const CONNECT_SERVICE_ACTOR = "connect-token";

/** `lastUsedAt` is written at most once a minute per token. */
const LAST_USED_EVERY_MS = 60 * 1000;

/** Who is connecting the agent. */
export type AgentCreator =
  | { kind: "connect"; token: ConnectTokenPrincipal }
  | { kind: "key"; userId: string; userEmail: string; keyId: string }
  | { kind: "session"; userId: string; userEmail: string }
  /** A sign-up the agent started. The person is the one who approved it. */
  | { kind: "signup"; userId: string; userEmail: string; signupId: string };

export interface ConnectAgentInput {
  organizationId: string;
  vaultId: string;
  /** Unset: the server picks `<runtime>-<4 hex>`. */
  name?: string;
  /**
   * The machine's host name, sent by the connect script. With no `name`,
   * the agent is named after it: the host name as is, or with 4 hex
   * characters when a live agent on the vault holds it already.
   */
  host?: string;
  runtime: AgentRuntime;
  /** A short lowercase label. It never decides access. Unset: not known. */
  provider?: string;
  /** Which agent this is, as it says itself. It never decides access. */
  kind?: string;
  /** Unset: the credential stops only when the agent is disconnected. */
  expiresAt?: Date;
  creator: AgentCreator;
}

/** What the create answers. `credential` is the only copy of the token. */
export interface ConnectedAgent {
  id: string;
  name: string;
  vaultId: string;
  runtime: string | null;
  provider: string | null;
  kind: string | null;
  createdAt: Date;
  expiresAt: Date | null;
  credential: string;
}

export type ConnectAgentResult =
  | { ok: true; agent: ConnectedAgent }
  /**
   * The connect token stopped between its check and the create: turned
   * off, or for a one-use token used by another call or expired.
   */
  | { ok: false; reason: "token_stopped" };

/** A credential that still works at `now`. */
const liveCredential = (now: Date): Prisma.AgentCredentialWhereInput => ({
  revokedAt: null,
  OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
});

/**
 * A live agent: one whose credential still works. An expired or
 * disconnected agent is not live, and neither is one from before 3.0 (its
 * old token no longer works), so its name is free.
 */
const liveAgent = (now: Date): Prisma.AgentWhereInput => ({
  credentials: { some: liveCredential(now) },
});

/**
 * Whether a live agent on the vault holds this name already. A caller
 * outside the create's lock uses it to refuse early: the create checks
 * again under its lock.
 */
export const agentNameTakenInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
  name: string,
  now: Date,
): Promise<boolean> =>
  (await tx.agent.count({
    where: {
      workspaceId: vaultId,
      workspace: { organizationId },
      name,
      ...liveAgent(now),
    },
  })) > 0;

const pickName = async (
  tx: Prisma.TransactionClient,
  input: ConnectAgentInput,
  now: Date,
): Promise<string> => {
  const { organizationId, vaultId } = input;
  if (input.name !== undefined) {
    if (
      await agentNameTakenInTx(tx, organizationId, vaultId, input.name, now)
    ) {
      throw new ServiceError(
        "CONFLICT",
        "An agent with this name is already connected to this vault.",
      );
    }
    return input.name;
  }
  const host =
    input.host !== undefined
      ? agentNameFromHost(input.host, input.runtime)
      : undefined;
  if (host !== undefined) {
    if (!(await agentNameTakenInTx(tx, organizationId, vaultId, host, now))) {
      return host;
    }
    // Room for the "-abcd" suffix inside the name's limit.
    const stem = host.slice(0, MAX_AGENT_NAME_LENGTH - 5);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const name = `${stem}-${randomBytes(2).toString("hex")}`;
      if (!(await agentNameTakenInTx(tx, organizationId, vaultId, name, now))) {
        return name;
      }
    }
  }
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const name = `${input.runtime}-${randomBytes(2).toString("hex")}`;
    if (!(await agentNameTakenInTx(tx, organizationId, vaultId, name, now))) {
      return name;
    }
  }
  throw new ServiceError(
    "CONFLICT",
    "Could not pick a free name. Send a name.",
  );
};

/** Checks an expiry against the window. `UNPROCESSABLE` outside it. */
export const assertAgentExpiry = (expiresAt: Date, now: Date): void => {
  const ahead = expiresAt.getTime() - now.getTime();
  if (
    Number.isNaN(ahead) ||
    ahead < MIN_AGENT_EXPIRY_MS ||
    ahead > MAX_AGENT_EXPIRY_MS
  ) {
    throw new ServiceError(
      "UNPROCESSABLE",
      "expiresAt must be at least 5 minutes and at most 90 days ahead.",
    );
  }
};

/**
 * One name writer per vault at a time, so two creates with one name cannot
 * both pass the check. Held until the transaction ends.
 */
const lockVaultNames = (tx: Prisma.TransactionClient, vaultId: string) =>
  tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`agent-name:${vaultId}`}))`;

/**
 * The create's name rule, for a rename: takes the vault's name lock and
 * refuses a name a live agent on the vault holds. Inside the caller's
 * transaction, so the check and the write that follows are one step.
 */
export const assertAgentNameFreeInTx = async (
  tx: Prisma.TransactionClient,
  organizationId: string,
  vaultId: string,
  name: string,
  now: Date,
): Promise<void> => {
  await lockVaultNames(tx, vaultId);
  if (await agentNameTakenInTx(tx, organizationId, vaultId, name, now)) {
    throw new ServiceError(
      "CONFLICT",
      "An agent with this name is already connected to this vault.",
    );
  }
};

/**
 * The member a connect token's audit row names. The row's actor is the
 * token (`actorKind: 'service'`): the user columns are required, so they
 * carry the person who made the token, or the organization's earliest
 * owner when that person is gone. No reader may present them as the actor.
 * Exported for its own test: the audit writer refuses a suspended member
 * too, and each of the two must hold alone.
 */
export const auditMemberFor = async (
  tx: Prisma.TransactionClient,
  token: ConnectTokenPrincipal,
): Promise<{ userId: string; userEmail: string }> => {
  const active = {
    organizationId: token.organizationId,
    status: { not: "suspended" },
  };
  const select = { userId: true, userEmail: true } as const;
  const maker = token.createdByUserId
    ? await tx.organizationMember.findFirst({
        where: { ...active, userId: token.createdByUserId },
        select,
      })
    : null;
  const member =
    maker ??
    (await tx.organizationMember.findFirst({
      where: { ...active, role: "owner" },
      orderBy: [{ createdAt: "asc" }, { userId: "asc" }],
      select,
    }));
  // Fail closed: no one to record it against, so nothing is made.
  if (!member) throw new ServiceError("FORBIDDEN", "Not allowed.");
  return member;
};

/**
 * Makes the agent, its link to the vault's access record, its credential
 * and its audit row in one transaction: none exists without the others.
 */
export const connectAgent = async (
  input: ConnectAgentInput,
  now: Date = new Date(),
): Promise<ConnectAgentResult> => {
  const { organizationId, vaultId } = input;
  if (input.expiresAt) assertAgentExpiry(input.expiresAt, now);
  // The build's own limit on agents, as on the old create call.
  await getResourceHooks().beforeCreateAgent(organizationId, vaultId);

  return db.$transaction((tx) => connectAgentInTx(tx, input, now));
};

/**
 * The create itself, inside the caller's transaction, so a caller with a
 * row of its own to write makes both or neither.
 * The caller has checked the expiry window and asked the build's limit on
 * agents: `connectAgent` does both before it opens its transaction.
 */
export const connectAgentInTx = async (
  tx: Prisma.TransactionClient,
  input: ConnectAgentInput,
  now: Date,
): Promise<ConnectAgentResult> => {
  const { organizationId, vaultId, creator } = input;
  if (creator.kind === "connect") {
    // Checked again inside the transaction: a token turned off since its
    // check makes nothing. The row says which kind it is, not the caller.
    const live = await tx.connectToken.findFirst({
      where: {
        id: creator.token.id,
        organizationId,
        vaultId,
        revokedAt: null,
      },
      select: { singleUse: true },
    });
    if (!live) return { ok: false, reason: "token_stopped" };
    if (live.singleUse) {
      // Spent here, by a write that asks again whether it is still good.
      // Two calls with one token meet on this row: the second waits for
      // the first, then finds it used and changes nothing. A create that
      // fails further down rolls this back, so the token is not lost.
      // The database clock is read by the conditional write, including
      // after waiting for a row lock. A request's start time must not
      // extend a token's expiry while the transaction is waiting. These
      // Prisma columns are UTC timestamp-without-zone, so explicitly drop
      // the clock's zone in UTC instead of using the session's time zone.
      const count = await tx.$executeRaw`
        UPDATE connect_tokens SET used_at = (clock_timestamp() AT TIME ZONE 'UTC')
        WHERE id = ${creator.token.id}
          AND organization_id = ${organizationId}
          AND vault_id = ${vaultId}
          AND single_use = true
          AND revoked_at IS NULL
          AND used_at IS NULL
          AND expires_at > (clock_timestamp() AT TIME ZONE 'UTC')
      `;
      if (count === 0) return { ok: false, reason: "token_stopped" };
    }
  }
  await lockVaultNames(tx, vaultId);
  const vault = await requireAgentVault(organizationId, vaultId, tx);
  const name = await pickName(tx, input, now);

  const agent = await tx.agent.create({
    data: {
      workspaceId: vault.vaultId,
      name,
      // The old model's handle. Nothing new reads it: a random one keeps
      // the old unique rule out of the way of freed names.
      identifier: `agent-${randomBytes(8).toString("hex")}`,
      runtime: input.runtime,
      provider: input.provider ?? null,
      kind: input.kind ?? null,
    },
    select: {
      id: true,
      name: true,
      runtime: true,
      provider: true,
      kind: true,
      createdAt: true,
    },
  });
  await tx.agentProfile.create({
    data: {
      agentId: agent.id,
      profileId: vault.profileId,
      organizationId: vault.organizationId,
    },
  });
  const made = makeCredential("agent");
  await tx.agentCredential.create({
    data: {
      organizationId: vault.organizationId,
      agentId: agent.id,
      tokenId: made.tokenId,
      secretHash: made.secretHash,
      expiresAt: input.expiresAt ?? null,
      createdVia: creator.kind,
      createdBy:
        creator.kind === "connect"
          ? creator.token.tokenId
          : creator.kind === "key"
            ? creator.keyId
            : creator.userId,
    },
  });

  // Ids and names only: never the credential.
  const metadata: Prisma.InputJsonObject = {
    agentId: agent.id,
    name: agent.name,
    vaultId: vault.vaultId,
    runtime: input.runtime,
    provider: agent.provider,
    kind: agent.kind,
    credentialId: made.tokenId,
    expiresAt: input.expiresAt?.toISOString() ?? null,
    via: creator.kind,
    connectTokenId: creator.kind === "connect" ? creator.token.tokenId : null,
    viaKeyId: creator.kind === "key" ? creator.keyId : null,
    ...(creator.kind === "signup" ? { signupId: creator.signupId } : {}),
  };
  const row = {
    organizationId: vault.organizationId,
    workspaceId: vault.vaultId,
    action: AUDIT_ACTIONS.CREATE,
    service: AUDIT_SERVICES.AGENT,
    status: AUDIT_STATUS.SUCCESS,
    source: AUDIT_SOURCE.API,
    metadata,
  };
  if (creator.kind === "connect") {
    await tx.connectToken.updateMany({
      where: {
        id: creator.token.id,
        organizationId,
        OR: [
          { lastUsedAt: null },
          {
            lastUsedAt: {
              lt: new Date(now.getTime() - LAST_USED_EVERY_MS),
            },
          },
        ],
      },
      data: { lastUsedAt: now },
    });
    const member = await auditMemberFor(tx, creator.token);
    await writeServiceAuditRowOrThrow(
      tx,
      { ...row, ...member },
      CONNECT_SERVICE_ACTOR,
    );
  } else {
    await writeAuditRowOrThrow(tx, {
      ...row,
      userId: creator.userId,
      userEmail: creator.userEmail,
    });
  }

  return {
    ok: true,
    agent: {
      id: agent.id,
      name: agent.name,
      vaultId: vault.vaultId,
      runtime: agent.runtime,
      provider: agent.provider,
      kind: agent.kind,
      createdAt: agent.createdAt,
      expiresAt: input.expiresAt ?? null,
      credential: made.token,
    },
  };
};
