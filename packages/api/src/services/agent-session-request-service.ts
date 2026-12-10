import { randomBytes } from "node:crypto";
import { db, Prisma } from "@onecli/db";
import {
  encodeSecret,
  hashCredential,
  matchCredential,
} from "../lib/credentials";
import { logger } from "../lib/logger";
import { canUseVault } from "../providers/access-check";
import {
  resolveSessionServices,
  resolveSessionSources,
} from "./agent-session-access";
import {
  SESSION_ISSUES,
  assertCanStartAgentSessionInTx,
  sessionEndOf,
  startAgentSessionInTx,
} from "./agent-session-service";
import type { SessionEnd } from "./agent-session-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  AUDIT_STATUS,
  withAuditTx,
  writeAuditRowOrThrow,
  writeSystemAuditRowOrThrow,
} from "./audit-service";
import { ServiceError } from "./errors";
import {
  deleteStaleThrottles,
  lockPersonTries,
  recordWrongCode,
  takeCreateSlot,
} from "./agent-session-request-throttle";

/**
 * An agent session request: an agent with no token asks a person to start
 * a session for it. The agent asks for a short code and a poll token,
 * shows its person the code and a link, and polls. A signed-in person
 * checks that the page shows this code (or types it, if they opened the
 * page without the link), picks a vault, the services and an end, and
 * approves.
 * The agent's next poll then starts the session and hands over its token,
 * once.
 *
 * What keeps it safe:
 *
 * - The code alone gives nothing. It is read only for a signed-in person,
 *   and the token goes only to the holder of the poll token, which the
 *   person never sees.
 * - Neither the code nor the poll token is stored: the row holds a keyed
 *   hash of each. No session token is stored either, because the session
 *   is started in the same transaction that hands its token over.
 * - The row names no organization until a person approves it. The vault is
 *   one that person can use, and the services are that vault's.
 * - Wrong codes are counted per person and new requests per address.
 *
 * Nothing here logs a code, a poll token or a session's token. A request
 * is logged by its id.
 */

const log = logger.child({ component: "agent-session-request" });

/** 20 letters: no vowels, so no words, and none that looks like another. */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
export const USER_CODE_LENGTH = 8;

/** How long a request lives, from its start to the collect. */
export const SESSION_REQUEST_LIFETIME_MS = 15 * 60 * 1000;

/** Seconds the agent leaves between polls, and what a hasty poll adds. */
export const POLL_INTERVAL_SECONDS = 5;
export const POLL_SLOW_DOWN_SECONDS = 5;

export const POLL_TOKEN_PREFIX = "oc_poll_";

const STATUS = {
  pending: "pending",
  approved: "approved",
  denied: "denied",
  used: "used",
} as const;

/** The largest byte value that maps onto the alphabet with no bias. */
const UNBIASED_BELOW = 256 - (256 % USER_CODE_ALPHABET.length);

/** A new code, each letter drawn evenly. */
export const makeUserCode = (): string => {
  let code = "";
  while (code.length < USER_CODE_LENGTH) {
    for (const byte of randomBytes(USER_CODE_LENGTH * 2)) {
      if (byte >= UNBIASED_BELOW) continue;
      code += USER_CODE_ALPHABET[byte % USER_CODE_ALPHABET.length];
      if (code.length === USER_CODE_LENGTH) break;
    }
  }
  return code;
};

/** `KTRMDQWX` as people read it: `KTRM-DQWX`. */
export const formatUserCode = (code: string): string =>
  `${code.slice(0, 4)}-${code.slice(4)}`;

const CODE_SHAPE = new RegExp(
  `^[${USER_CODE_ALPHABET}]{${String(USER_CODE_LENGTH)}}$`,
);

/**
 * What a person typed, as the code it may be: upper case, with the dash
 * and any spaces taken out. `null` when it cannot be a code at all.
 */
export const normalizeUserCode = (typed: string): string | null => {
  const code = typed.toUpperCase().replace(/[\s-]/g, "");
  return CODE_SHAPE.test(code) ? code : null;
};

/** A label of its own, so a code's hash is never a token's. */
const userCodeHash = (code: string): string =>
  hashCredential(`agent-session-request-code:${code}`);

export interface StartSessionRequestInput {
  name?: string;
  /** What the agent says it runs on. A label. */
  runtime?: string;
  /** Which agent this is, as it says itself. It never decides access. */
  kind?: string;
  /** The caller's address, for the limit on new requests. */
  address: string;
}

/** What the agent gets back. The code and the token exist only here. */
export interface StartedSessionRequest {
  id: string;
  userCode: string;
  pollToken: string;
  expiresAt: Date;
  interval: number;
}

export type StartSessionRequestResult =
  | { kind: "started"; request: StartedSessionRequest }
  | { kind: "rate_limited"; retryAfterSeconds: number };

/**
 * A clash on the code's own unique column, and no other: a clash anywhere
 * else is a real error and is thrown. Prisma names the target by field or
 * by index, depending on the engine.
 */
export const isUserCodeClash = (err: unknown): boolean =>
  err instanceof Prisma.PrismaClientKnownRequestError &&
  err.code === "P2002" &&
  /user_?code_?hash/i.test(String(err.meta?.target ?? ""));

/**
 * Starts a request. Counted against the caller's address first: a refused
 * call writes no request.
 */
export const startSessionRequest = async (
  input: StartSessionRequestInput,
  now: Date = new Date(),
): Promise<StartSessionRequestResult> => {
  const slot = await db.$transaction((tx) =>
    takeCreateSlot(tx, input.address, now),
  );
  if (!slot.allowed) {
    return { kind: "rate_limited", retryAfterSeconds: slot.retryAfterSeconds };
  }
  const pollToken = `${POLL_TOKEN_PREFIX}${encodeSecret(randomBytes(32))}`;
  const expiresAt = new Date(now.getTime() + SESSION_REQUEST_LIFETIME_MS);
  // Two live requests cannot share a code: the column is unique. A clash is
  // about one in a billion per live request, and a new code settles it.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const code = makeUserCode();
    try {
      const row = await db.agentSessionRequest.create({
        data: {
          userCodeHash: userCodeHash(code),
          pollTokenHash: hashCredential(pollToken),
          name: input.name ?? null,
          runtime: input.runtime ?? null,
          kind: input.kind ?? null,
          pollIntervalSeconds: POLL_INTERVAL_SECONDS,
          expiresAt,
          createdAt: now,
        },
        select: { id: true },
      });
      log.info({ requestId: row.id }, "agent session request started");
      return {
        kind: "started",
        request: {
          id: row.id,
          userCode: formatUserCode(code),
          pollToken,
          expiresAt,
          interval: POLL_INTERVAL_SECONDS,
        },
      };
    } catch (err) {
      if (!isUserCodeClash(err)) throw err;
    }
  }
  throw new Error("agent session request: no free code after 4 tries");
};

/** The signed-in person who types a code. */
export interface RequestPerson {
  userId: string;
  userEmail: string;
  organizationId: string;
}

/** What the person is shown before they decide. Never the code. */
export interface SessionRequestView {
  id: string;
  name: string | null;
  runtime: string | null;
  kind: string | null;
  expiresAt: Date;
}

export type CodeResult<T> =
  | { kind: "ok"; value: T }
  /** Not a live code. Counted against the person. */
  | { kind: "wrong" }
  | { kind: "locked"; retryAfterSeconds: number };

const requestSelect = {
  id: true,
  name: true,
  runtime: true,
  kind: true,
  status: true,
  expiresAt: true,
} satisfies Prisma.AgentSessionRequestSelect;

type RequestRow = Prisma.AgentSessionRequestGetPayload<{
  select: typeof requestSelect;
}>;

/**
 * Runs `act` on the pending request the typed code names, with the
 * person's tries taken one at a time. A code that is not live (never
 * issued, expired, decided already, or not the request in the path) is
 * one wrong try, and all of them read the same from outside.
 *
 * `act` throws to refuse a right code (a name that is taken): that is not
 * a wrong try, and the transaction rolls back with nothing counted.
 */
const withTypedCode = async <T>(
  person: RequestPerson,
  typed: string,
  expectedId: string | null,
  now: Date,
  act: (tx: Prisma.TransactionClient, row: RequestRow) => Promise<T>,
): Promise<CodeResult<T>> =>
  db.$transaction(async (tx): Promise<CodeResult<T>> => {
    const tries = await lockPersonTries(tx, person.userId, now);
    if (!tries.allowed) {
      return { kind: "locked", retryAfterSeconds: tries.retryAfterSeconds };
    }
    const code = normalizeUserCode(typed);
    const found = code
      ? await tx.agentSessionRequest.findUnique({
          where: { userCodeHash: userCodeHash(code) },
          select: { id: true },
        })
      : null;
    // The row is locked before it is read for good, so an approval and a
    // denial that arrive together decide it once.
    if (found) {
      await tx.$queryRaw`SELECT id FROM agent_session_requests WHERE id = ${found.id} FOR UPDATE`;
    }
    const row = found
      ? await tx.agentSessionRequest.findUnique({
          where: { id: found.id },
          select: requestSelect,
        })
      : null;
    if (
      !row ||
      row.status !== STATUS.pending ||
      row.expiresAt.getTime() <= now.getTime() ||
      (expectedId !== null && row.id !== expectedId)
    ) {
      await recordWrongCode(tx, person.userId, now);
      return { kind: "wrong" };
    }
    return { kind: "ok", value: await act(tx, row) };
  });

const toView = (row: RequestRow): SessionRequestView => ({
  id: row.id,
  name: row.name,
  runtime: row.runtime,
  kind: row.kind,
  expiresAt: row.expiresAt,
});

/** Looks a typed code up, for the screen that asks the person to decide. */
export const verifySessionRequestCode = (
  person: RequestPerson,
  typed: string,
  now: Date = new Date(),
): Promise<CodeResult<SessionRequestView>> =>
  withTypedCode(person, typed, null, now, async (_tx, row) => toView(row));

/** What the person chose for the session: what the dashboard's dialog holds. */
export interface SessionRequestApproval {
  vaultId: string;
  services: "all" | readonly string[];
  sourceIds?: readonly string[];
  /** Unset: the name the agent asked for, else the server picks one. */
  name?: string;
  end?: SessionEnd;
}

/**
 * Approves a request: a session on one vault, for chosen services, with an
 * end. Every rule a session started in the dashboard is under is asked
 * here, so the person hears of a problem while they are looking: the vault
 * must be one they can use (`NOT_FOUND` otherwise, as for a vault that
 * does not exist), each id must be a service or a source the vault has
 * now, the end must be in the window, the name must be free and the plan's
 * limit must have room. The session itself is started when the poll
 * token's holder collects, which checks again.
 *
 * What was chosen is kept on the row as ids and a time: `"all"` is the
 * services the vault has at the approval, not at the collect.
 *
 * The reads that need no code run before the code's transaction opens:
 * inside it, each approval would hold one connection and wait for another.
 */
export const approveSessionRequest = async (
  person: RequestPerson,
  requestId: string,
  typed: string,
  approval: SessionRequestApproval,
  now: Date = new Date(),
): Promise<CodeResult<SessionRequestView>> => {
  const { organizationId, userId } = person;
  const { vaultId } = approval;
  const sessionExpiresAt = sessionEndOf(approval.end, now);
  const vault = await db.workspace.findFirst({
    where: { id: vaultId, organizationId },
    select: { id: true },
  });
  if (!vault || !(await canUseVault(userId, { id: vaultId, organizationId }))) {
    throw new ServiceError("NOT_FOUND", "Vault not found.");
  }
  const [services, sourceIds] = await Promise.all([
    resolveSessionServices(db, organizationId, vaultId, approval.services),
    resolveSessionSources(
      db,
      organizationId,
      vaultId,
      approval.sourceIds ?? [],
    ),
  ]);
  const serviceIds = [...services.secretIds, ...services.connectionIds];
  return withTypedCode(person, typed, requestId, now, async (tx, row) => {
    const name = approval.name ?? row.name;
    await assertCanStartAgentSessionInTx(
      tx,
      { organizationId, vaultId, name: name ?? undefined },
      now,
    );
    await tx.agentSessionRequest.update({
      where: { id: row.id },
      data: {
        status: STATUS.approved,
        name,
        organizationId,
        vaultId,
        serviceIds,
        sourceIds,
        sessionExpiresAt,
        decidedByUserId: userId,
        decidedByUserEmail: person.userEmail,
        decidedAt: now,
      },
    });
    await writeAuditRowOrThrow(tx, {
      organizationId,
      workspaceId: vaultId,
      userId,
      userEmail: person.userEmail,
      action: AUDIT_ACTIONS.UPDATE,
      resource: AUDIT_RESOURCES.AGENT_SESSION_REQUEST,
      status: AUDIT_STATUS.SUCCESS,
      source: AUDIT_SOURCE.API,
      // Ids, names and counts: never the code or the poll token.
      metadata: {
        requestId: row.id,
        decision: "approve",
        vaultId,
        name,
        kind: row.kind,
        services: approval.services === "all" ? "all" : "chosen",
        serviceCount: serviceIds.length,
        sourceCount: sourceIds.length,
        sessionExpiresAt: sessionExpiresAt?.toISOString() ?? null,
      },
    });
    log.info(
      { requestId: row.id, organizationId, vaultId, userId },
      "agent session request approved",
    );
    return toView({ ...row, name });
  });
};

/** Denies a request. It starts nothing, and the code is spent. */
export const denySessionRequest = (
  person: RequestPerson,
  requestId: string,
  typed: string,
  now: Date = new Date(),
): Promise<CodeResult<SessionRequestView>> =>
  withTypedCode(person, typed, requestId, now, async (tx, row) => {
    await tx.agentSessionRequest.update({
      where: { id: row.id },
      data: {
        status: STATUS.denied,
        decidedByUserId: person.userId,
        decidedByUserEmail: person.userEmail,
        decidedAt: now,
      },
    });
    await writeAuditRowOrThrow(tx, {
      organizationId: person.organizationId,
      userId: person.userId,
      userEmail: person.userEmail,
      action: AUDIT_ACTIONS.UPDATE,
      resource: AUDIT_RESOURCES.AGENT_SESSION_REQUEST,
      status: AUDIT_STATUS.SUCCESS,
      source: AUDIT_SOURCE.API,
      metadata: {
        requestId: row.id,
        decision: "deny",
        name: row.name,
        kind: row.kind,
      },
    });
    log.info(
      { requestId: row.id, userId: person.userId },
      "agent session request denied",
    );
    return toView(row);
  });

/** The session a collect started. `token` is its only copy. */
export interface CollectedSession {
  sessionId: string;
  token: string;
  /** Who approved: the person the session answers to. */
  startedBy: RequestPerson;
}

export type PollResult =
  /** No such request, or not its poll token. One answer for both. */
  | { kind: "invalid" }
  | { kind: "pending" }
  | { kind: "slow_down"; interval: number }
  | { kind: "denied" }
  /** The person approved, and the session could not be started. */
  | { kind: "not_started"; reason: NotStartedReason }
  | { kind: "expired" }
  | { kind: "session"; session: CollectedSession };

type PollStep =
  | Exclude<PollResult, { kind: "invalid" | "session" }>
  | { kind: "collect" };

const pollSelect = {
  id: true,
  name: true,
  runtime: true,
  kind: true,
  status: true,
  expiresAt: true,
  organizationId: true,
  vaultId: true,
  serviceIds: true,
  sourceIds: true,
  sessionExpiresAt: true,
  decidedByUserId: true,
  decidedByUserEmail: true,
  pollIntervalSeconds: true,
  lastPolledAt: true,
} satisfies Prisma.AgentSessionRequestSelect;

type PollRow = Prisma.AgentSessionRequestGetPayload<{
  select: typeof pollSelect;
}>;

/**
 * One poll's place in the request, read and written with the row locked,
 * so two polls that arrive together are taken in turn: the second comes
 * too soon after the first.
 */
const stepPoll = (requestId: string, now: Date): Promise<PollStep> =>
  db.$transaction(async (tx): Promise<PollStep> => {
    await tx.$queryRaw`SELECT id FROM agent_session_requests WHERE id = ${requestId} FOR UPDATE`;
    const row = await tx.agentSessionRequest.findUnique({
      where: { id: requestId },
      select: pollSelect,
    });
    // Deleted by the clean-up since the token was checked: it had expired.
    if (!row) return { kind: "expired" };
    // A request is used once: after the collect it is over for good.
    if (row.status === STATUS.used) return { kind: "expired" };
    // Denied by a person: no vault was ever picked. A request that holds
    // one was approved, and closed when its collect started nothing. The
    // row keeps no reason: the first answer and the audit row said it.
    if (row.status === STATUS.denied) {
      return row.vaultId === null
        ? { kind: "denied" }
        : { kind: "not_started", reason: "refused" };
    }
    if (row.expiresAt.getTime() <= now.getTime()) return { kind: "expired" };
    const tooSoon =
      row.lastPolledAt !== null &&
      now.getTime() - row.lastPolledAt.getTime() <
        row.pollIntervalSeconds * 1000;
    if (tooSoon) {
      const interval = row.pollIntervalSeconds + POLL_SLOW_DOWN_SECONDS;
      await tx.agentSessionRequest.update({
        where: { id: requestId },
        data: { pollIntervalSeconds: interval, lastPolledAt: now },
      });
      return { kind: "slow_down", interval };
    }
    await tx.agentSessionRequest.update({
      where: { id: requestId },
      data: { lastPolledAt: now },
    });
    return row.status === STATUS.approved
      ? { kind: "collect" }
      : { kind: "pending" };
  });

/** The approval's own columns, all set by `approveSessionRequest` together. */
const approvalOf = (row: PollRow) =>
  row.organizationId !== null &&
  row.vaultId !== null &&
  row.decidedByUserId !== null &&
  row.decidedByUserEmail !== null
    ? {
        organizationId: row.organizationId,
        vaultId: row.vaultId,
        userId: row.decidedByUserId,
        userEmail: row.decidedByUserEmail,
      }
    : null;

/** Thrown inside the collect: another poll collected since this one's turn. */
class AlreadyCollected extends Error {}

/**
 * Why an approved request started no session, each with the words the
 * agent is told. The person said yes: what stood in the way came after.
 */
export const NOT_STARTED_REASONS = {
  vault_lost: "the person who approved can no longer use the vault",
  end_passed: "the end they chose has passed",
  name_taken:
    "an agent session on the vault that is not over (live or paused) has taken the name",
  service_gone: "a service or source they chose is no longer in the vault",
  not_allowed:
    "the plan's limit of agent sessions that are not over (live or paused) is reached, or starting one is not allowed",
  refused: "it was refused when you collected it",
} as const;

export type NotStartedReason = keyof typeof NOT_STARTED_REASONS;

/** What writes the audit row of an approved request that started nothing. */
export const SESSION_REQUEST_SYSTEM_ACTOR = "agent-session-request";

/** Thrown inside the collect by its own two checks. */
class CollectRefused extends Error {
  constructor(readonly reason: NotStartedReason) {
    super(NOT_STARTED_REASONS[reason]);
  }
}

/** The reason behind a refusal the start itself threw. */
const reasonOf = (err: ServiceError): NotStartedReason => {
  if (err.details.some((d) => d.issue === SESSION_ISSUES.nameTaken)) {
    return "name_taken";
  }
  if (err.code === "NOT_FOUND") return "service_gone";
  if (err.code === "FORBIDDEN") return "not_allowed";
  return "refused";
};

/**
 * Starts the approved session and marks the request used, in one
 * transaction with the session's audit row: a token exists only in an
 * answer that reached the poll token's holder. The person who approved is
 * checked again, since up to 15 minutes have passed: they must still be
 * able to use the vault, the services must still be the vault's, and the
 * audit row is refused for anyone who is no longer an active member, which
 * rolls the start back.
 *
 * Any refusal ends the request, so a request never stays half done. The
 * agent hears that its person approved and why no session started
 * (`not_started` with its reason), and a system audit row says the same
 * beside the approval's row. A database error is thrown as it is: the
 * request stays approved and the next poll tries again.
 */
const collect = async (requestId: string, now: Date): Promise<PollResult> => {
  const row = await db.agentSessionRequest.findUnique({
    where: { id: requestId },
    select: pollSelect,
  });
  const approval = row ? approvalOf(row) : null;
  if (!row || !approval) return { kind: "denied" };
  const { organizationId, vaultId, userId, userEmail } = approval;
  try {
    if (!(await canUseVault(userId, { id: vaultId, organizationId }))) {
      throw new CollectRefused("vault_lost");
    }
    if (
      row.sessionExpiresAt &&
      row.sessionExpiresAt.getTime() <= now.getTime()
    ) {
      throw new CollectRefused("end_passed");
    }
    const made = await withAuditTx(
      async (tx) => {
        const [locked] = await tx.$queryRaw<{ status: string }[]>`
          SELECT status FROM agent_session_requests WHERE id = ${requestId} FOR UPDATE`;
        if (locked?.status !== STATUS.approved) throw new AlreadyCollected();
        const [services, sourceIds] = await Promise.all([
          resolveSessionServices(tx, organizationId, vaultId, row.serviceIds),
          resolveSessionSources(tx, organizationId, vaultId, row.sourceIds),
        ]);
        const session = await startAgentSessionInTx(
          tx,
          {
            organizationId,
            vaultId,
            name: row.name ?? undefined,
            kind: row.kind,
            runtime: row.runtime,
            expiresAt: row.sessionExpiresAt,
            starter: { via: "request", userId },
            services: { ...services, sourceIds },
          },
          now,
        );
        await tx.agentSessionRequest.update({
          where: { id: requestId },
          data: { status: STATUS.used, sessionId: session.id },
        });
        return session;
      },
      (session) => ({
        organizationId,
        workspaceId: vaultId,
        userId,
        userEmail,
        action: AUDIT_ACTIONS.CREATE,
        resource: AUDIT_RESOURCES.AGENT_SESSION,
        source: AUDIT_SOURCE.API,
        // Ids and names only: never the token.
        metadata: {
          sessionId: session.id,
          name: session.name,
          vaultId,
          tokenId: session.tokenId,
          kind: row.kind,
          expiresAt: session.expiresAt?.toISOString() ?? null,
          serviceCount: session.serviceCount,
          via: "request",
          requestId,
        },
      }),
    );
    log.info(
      { requestId, sessionId: made.id, organizationId, vaultId },
      "agent session request collected",
    );
    return {
      kind: "session",
      session: {
        sessionId: made.id,
        token: made.token,
        startedBy: { userId, userEmail, organizationId },
      },
    };
  } catch (err) {
    if (err instanceof AlreadyCollected) return { kind: "expired" };
    const reason =
      err instanceof CollectRefused
        ? err.reason
        : err instanceof ServiceError
          ? reasonOf(err)
          : null;
    if (reason === null) throw err;
    const closed = await closeUnstarted(
      { requestId, organizationId, vaultId, userId },
      { name: row.name, kind: row.kind },
      reason,
    );
    log.warn(
      { requestId, organizationId, vaultId, reason },
      "agent session request could not be collected",
    );
    // Another poll closed or collected it first: this one is over.
    return closed ? { kind: "not_started", reason } : { kind: "expired" };
  }
};

/**
 * Ends an approved request that started no session, with a system audit
 * row in the same transaction: the approval's row would else be the last
 * word, and it says yes. Nobody acted, so the row names no person: the
 * approver's id is in its metadata. False when another poll closed or
 * collected the request first.
 */
const closeUnstarted = async (
  ids: {
    requestId: string;
    organizationId: string;
    vaultId: string;
    userId: string;
  },
  asked: { name: string | null; kind: string | null },
  reason: NotStartedReason,
): Promise<boolean> => {
  const { requestId, organizationId, vaultId, userId } = ids;
  const close = (client: Prisma.TransactionClient) =>
    client.agentSessionRequest.updateMany({
      where: { id: requestId, status: STATUS.approved },
      data: { status: STATUS.denied },
    });
  try {
    return await db.$transaction(async (tx) => {
      const { count } = await close(tx);
      if (count === 0) return false;
      await writeSystemAuditRowOrThrow(
        tx,
        {
          organizationId,
          workspaceId: vaultId,
          action: AUDIT_ACTIONS.UPDATE,
          resource: AUDIT_RESOURCES.AGENT_SESSION_REQUEST,
          status: AUDIT_STATUS.FAILURE,
          source: AUDIT_SOURCE.API,
          // Ids, names and the reason's code: never the code or a token.
          metadata: {
            requestId,
            decision: "not_started",
            reason,
            approvedByUserId: userId,
            vaultId,
            name: asked.name,
            kind: asked.kind,
          },
        },
        SESSION_REQUEST_SYSTEM_ACTOR,
      );
      return true;
    });
  } catch (err) {
    if (!(err instanceof ServiceError)) throw err;
    log.warn(
      { requestId, organizationId, vaultId, reason },
      "agent session request closed with no audit row: nobody to name in it",
    );
    return (await close(db)).count > 0;
  }
};

/** A hash no token has, compared so that a missing row costs the same. */
const NO_ROW_HASH = "0".repeat(64);

/** One poll by the agent. Only the poll token's holder gets past `invalid`. */
export const pollSessionRequest = async (
  requestId: string,
  pollToken: string,
  now: Date = new Date(),
): Promise<PollResult> => {
  const row = await db.agentSessionRequest.findUnique({
    where: { id: requestId },
    select: { pollTokenHash: true },
  });
  const matches =
    matchCredential(pollToken, row?.pollTokenHash ?? NO_ROW_HASH) !== null;
  if (!row || !matches) return { kind: "invalid" };
  const step = await stepPoll(requestId, now);
  return step.kind === "collect" ? collect(requestId, now) : step;
};

const HOUR_MS = 60 * 60 * 1000;

/**
 * How long a request's row is kept after its time is over. In that hour
 * a poll still finds the row and answers `expired_token`. Deleted at once,
 * the poll would find nothing and answer 401 "Invalid poll token", and
 * an agent that was polling would never learn that the request is over.
 */
const SESSION_REQUEST_KEPT_AFTER_EXPIRY_MS = HOUR_MS;

/**
 * Deletes the requests whose time ended an hour ago or more, whatever
 * their state, and the counters nothing needs any more. A session a
 * request started is not touched: the row only pointed at it.
 */
export const deleteExpiredSessionRequests = async (
  now: Date = new Date(),
): Promise<number> => {
  const { count } = await db.agentSessionRequest.deleteMany({
    where: {
      expiresAt: {
        lte: new Date(now.getTime() - SESSION_REQUEST_KEPT_AFTER_EXPIRY_MS),
      },
    },
  });
  await deleteStaleThrottles(db, now);
  return count;
};

/**
 * The hourly clean-up, started once by the api-server: shortly after boot,
 * then every hour. Timers are unref'd so they never hold the process.
 */
export const startSessionRequestCleanup = (): (() => void) => {
  const run = () =>
    deleteExpiredSessionRequests()
      .then((count) => {
        if (count > 0) {
          log.info({ count }, "expired agent session requests deleted");
        }
      })
      .catch((err: unknown) =>
        log.error({ err }, "agent session request clean-up failed"),
      );
  const first = setTimeout(run, 90_000);
  first.unref();
  const interval = setInterval(run, HOUR_MS);
  interval.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
};
