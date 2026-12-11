import type { NewSessionStarter } from "@onecli/api/services/agent-session-service";
import { nextVaultColor } from "@onecli/api/lib/vault-colors";
import type { PrismaClient } from "@prisma/client";

import { apiModule } from "./api.js";
import { E2E_PEPPER, newToken, storedHash } from "./credentials.js";
import type { Cx } from "./scenario.js";

/**
 * Agent sessions, as the API makes them.
 *
 * THE one place the suite makes a session, changes its list and ends it.
 * A session is started, and a service is put on its list or taken off it,
 * by the API's own session service (`startAgentSessionInTx`,
 * `addSessionAccessInTx`, `removeSessionAccessInTx`) inside a transaction of
 * the scenario's own database, so the rows the gateway reads are the rows
 * the product writes.
 *
 * Three things are still written by hand, each a state the service does
 * not make, and each says why where it is written:
 * - the scenario's own session (`seedSession`): its id and token come from
 *   the test's nonce before anything is seeded, and the service makes its
 *   own;
 * - a session the service refuses to start (`seedSession` again): no
 *   starter, a vault with no access profile, a hash under an earlier pepper;
 * - the end of a session (`endSession`): the service's end also tells the
 *   gateway, and the scenes about ending are about what the gateway does
 *   with and without being told.
 */

/** The gateway env that checks `oc_` tokens with the suite's pepper. */
export const PEPPER = { CREDENTIAL_PEPPER_SECRET: E2E_PEPPER };

/** What a session may list: a secret, a connected app, a password manager. */
export type Listed =
  | { readonly secret: string }
  | { readonly connection: string }
  | { readonly source: string };

export interface SessionSpec {
  readonly id: string;
  readonly vault: string;
  /** The whole `oc_agent_` token. Stored hashed, never as it is. */
  readonly token: string;
  readonly tokenId: string;
  /** The person who started it. `null`: nobody, which finds nothing. */
  readonly startedBy: string | null;
  /** Default `dashboard`. */
  readonly via?: "dashboard" | "key" | "request";
  /** The managing key that started it, when a key did. */
  readonly keyId?: string;
  /** Default: no end until someone ends it. */
  readonly expiresAt?: Date;
  /** The pepper its hash is made under. Default: the suite's. */
  readonly pepper?: string;
  readonly lists?: ReadonlyArray<Listed>;
}

/**
 * A person who may start a session on any vault of the organization: an
 * active owner. Made once per id.
 */
export const seedStarter = async (
  prisma: PrismaClient,
  organizationId: string,
  userId: string,
): Promise<void> => {
  const email = `${userId}@e2e.invalid`;
  await prisma.user.upsert({
    where: { id: userId },
    create: { id: userId, email, externalAuthId: userId },
    update: {},
  });
  await prisma.organizationMember.upsert({
    where: { organizationId_userId: { organizationId, userId } },
    create: { organizationId, userId, userEmail: email, role: "owner" },
    update: {},
  });
};

/** A person's role in the organization. */
export type Role = "owner" | "admin" | "member";

/**
 * One more person of the scenario's organization, with the role the scene
 * says. Before they start a session: `startSession` makes nobody. The
 * scenario's own starter is an owner, made by `seedWorld`.
 */
export const addPerson = async (
  cx: Cx,
  id: string,
  role: Role,
): Promise<string> => {
  const email = `${id}@e2e.invalid`;
  await cx.db.prisma.user.create({
    data: { id, email, externalAuthId: id },
  });
  await cx.db.prisma.organizationMember.create({
    data: { organizationId: cx.ids.org, userId: id, userEmail: email, role },
  });
  return id;
};

/**
 * Write a session and its list by hand, with an id and a token the caller
 * chose. Only for what the API's service does not make (see the top of
 * this file). The vault must exist.
 */
export const seedSession = async (
  prisma: PrismaClient,
  organizationId: string,
  spec: SessionSpec,
): Promise<void> => {
  await prisma.agentSession.create({
    data: {
      id: spec.id,
      organizationId,
      vaultId: spec.vault,
      name: spec.id,
      tokenId: spec.tokenId,
      secretHash: storedHash(spec.token, spec.pepper ?? E2E_PEPPER),
      startedByUserId: spec.startedBy,
      startedVia: spec.via ?? "dashboard",
      startedByKeyId: spec.keyId ?? null,
      expiresAt: spec.expiresAt ?? null,
    },
  });
  await listOn(prisma, organizationId, spec.id, spec.lists ?? []);
};

const idOf = (of: Listed): string =>
  "secret" in of ? of.secret : "connection" in of ? of.connection : of.source;

/** A list in the shape the API's session service takes. */
const servicesOf = (services: ReadonlyArray<Listed>) => ({
  secretIds: services.flatMap((of) => ("secret" in of ? [of.secret] : [])),
  connectionIds: services.flatMap((of) =>
    "connection" in of ? [of.connection] : [],
  ),
  sourceIds: services.flatMap((of) => ("source" in of ? [of.source] : [])),
});

/**
 * Put services on a session's list, through the API's own writer. No
 * check that the session is live or that the service is in its vault: a
 * scenario that lists another vault's service is testing that the gateway
 * does not serve it.
 */
export const listOn = async (
  prisma: PrismaClient,
  organizationId: string,
  sessionId: string,
  services: ReadonlyArray<Listed>,
): Promise<void> => {
  if (services.length === 0) return;
  const access = await import("@onecli/api/services/agent-session-access");
  await prisma.$transaction((tx) =>
    access.addSessionAccessInTx(
      tx,
      { id: sessionId, organizationId },
      servicesOf(services),
      null,
    ),
  );
};

/** Take services off a session's list, through the API's own writer. */
export const unlistFrom = async (
  prisma: PrismaClient,
  organizationId: string,
  sessionId: string,
  services: ReadonlyArray<Listed>,
): Promise<void> => {
  const access = await import("@onecli/api/services/agent-session-access");
  await prisma.$transaction(async (tx) => {
    for (const of of services) {
      await access.removeSessionAccessInTx(
        tx,
        { id: sessionId, organizationId },
        idOf(of),
      );
    }
  });
};

/**
 * End a session. The row stays. By hand: the API's `endAgentSession` also
 * tells the gateway, and a scenario decides for itself whether the gateway
 * is told.
 */
export const endSession = async (
  prisma: PrismaClient,
  sessionId: string,
): Promise<void> => {
  await prisma.agentSession.update({
    where: { id: sessionId },
    data: { endedAt: new Date() },
  });
};

/** Everything a vault holds now, as a list: what `services: "all"` gives. */
export const everythingIn = async (
  prisma: PrismaClient,
  vault: string,
): Promise<Listed[]> => {
  const [secrets, connections] = await Promise.all([
    prisma.secret.findMany({
      where: { workspaceId: vault, deletedAt: null },
      select: { id: true },
    }),
    prisma.appConnection.findMany({
      where: { workspaceId: vault, deletedAt: null },
      select: { id: true },
    }),
  ]);
  return [
    ...secrets.map((s) => ({ secret: s.id })),
    ...connections.map((c) => ({ connection: c.id })),
  ];
};

export interface StartedSession {
  readonly id: string;
  readonly vault: string;
  readonly token: string;
  readonly tokenId: string;
  /** The 43-character secret part of the token. */
  readonly secret: string;
}

/**
 * Start one more session in the scenario's organization, through the API's
 * session service, which makes its id and its token. Default: on the
 * scenario's vault, started by the scenario's starter, listing nothing,
 * with no end. Another starter must be added first: a person
 * (`addPerson`), with the role the scene is about, or an identity and its
 * key (`addMachine` and `addAuthKey`, or `signInDevice`).
 */
export const startSession = async (
  cx: Cx,
  tag: string,
  options: Partial<Pick<SessionSpec, "vault" | "expiresAt" | "lists">> & {
    /** Another person than the scenario's starter, made by `addPerson`,
     * or an identity with the key it starts the session with: a
     * machine's auth key, or a device key. */
    startedBy?: string | { identity: string; authKey: string };
  } = {},
): Promise<StartedSession> => {
  const vault = options.vault ?? cx.ids.vault;
  const startedBy = options.startedBy ?? cx.ids.starter;
  // An identity's session names no person: the gateway reads a device's
  // person from the identity.
  const starter: NewSessionStarter =
    typeof startedBy === "string"
      ? { via: "dashboard", userId: startedBy }
      : {
          via: "identity",
          identityId: startedBy.identity,
          authKeyId: startedBy.authKey,
        };
  const service = await apiModule(
    cx,
    () => import("@onecli/api/services/agent-session-service"),
  );
  const made = await cx.db.prisma.$transaction((tx) =>
    service.startAgentSessionInTx(
      tx,
      {
        organizationId: cx.ids.org,
        vaultId: vault,
        name: `${cx.ids.session}-${tag}`,
        expiresAt: options.expiresAt ?? null,
        starter,
        services: servicesOf(options.lists ?? []),
      },
      new Date(),
    ),
  );
  return {
    id: made.id,
    vault,
    token: made.token,
    tokenId: made.tokenId,
    secret: made.token.slice(made.token.lastIndexOf("_") + 1),
  };
};

/** Why the API's service would refuse a session. */
export type RefusedBecause =
  /** Nobody started it. */
  | { readonly why: "no-starter" }
  /** Its vault has no access profile. */
  | { readonly why: "no-profile"; readonly vault: string }
  /** Its hash is under a pepper the API no longer uses. */
  | { readonly why: "earlier-pepper"; readonly pepper: string };

/**
 * A session the API's service refuses to start, written by hand with a
 * token of its own, for the reason the call names. Anything the reason
 * does not change is the scenario's: its vault and its starter.
 */
export const sessionTheApiRefuses = async (
  cx: Cx,
  tag: string,
  because: RefusedBecause,
  lists: ReadonlyArray<Listed> = [],
): Promise<StartedSession> => {
  const made = newToken("oc_agent_");
  const id = `${cx.ids.session}-${tag}`;
  const vault = because.why === "no-profile" ? because.vault : cx.ids.vault;
  await seedSession(cx.db.prisma, cx.ids.org, {
    id,
    vault,
    token: made.token,
    tokenId: made.tokenId,
    startedBy: because.why === "no-starter" ? null : cx.ids.starter,
    ...(because.why === "earlier-pepper" ? { pepper: because.pepper } : {}),
    lists,
  });
  return { id, vault, ...made };
};

/**
 * A second vault in the scenario's organization, `<workspace>-<suffix>`,
 * with its access profile and a session on it. Sessions that draw from
 * different services are on different vaults, or list different ones.
 */
export const sessionOnNewVault = async (
  cx: Cx,
  suffix: string,
): Promise<StartedSession & { profile: string }> => {
  const vault = `${cx.ids.vault}-${suffix}`;
  const profile = `${vault}-profile`;
  await seedVault(cx.db.prisma, cx.ids.org, { vault, profile });
  const session = await startSession(cx, suffix, { vault });
  return { ...session, profile };
};

/**
 * A vault with its access profile and the link to it, and its tile's
 * colour picked as the API picks it, as the API makes every vault. A
 * session resolves only on a vault that has a profile.
 */
export const seedVault = async (
  prisma: PrismaClient,
  organizationId: string,
  made: { vault: string; profile: string },
): Promise<void> => {
  const used = await prisma.workspace.findMany({
    where: { organizationId },
    select: { color: true },
  });
  await prisma.workspace.create({
    data: {
      id: made.vault,
      name: made.vault,
      organizationId,
      color: nextVaultColor(used.map((row) => row.color)),
      accessProfile: {
        create: {
          organization: { connect: { id: organizationId } },
          profile: {
            create: {
              id: made.profile,
              organization: { connect: { id: organizationId } },
            },
          },
        },
      },
    },
  });
};
