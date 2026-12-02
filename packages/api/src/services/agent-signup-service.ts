import { randomBytes } from "node:crypto";
import { db, Prisma } from "@onecli/db";
import {
  encodeSecret,
  hashCredential,
  verifyCredential,
} from "../lib/credentials";
import { logger } from "../lib/logger";
import { getResourceHooks } from "../providers";
import {
  AGENT_RUNTIMES,
  agentNameTakenInTx,
  connectAgentInTx,
} from "./agent-credential-service";
import type { AgentRuntime, ConnectedAgent } from "./agent-credential-service";
import { ServiceError } from "./errors";
import {
  deleteStaleThrottles,
  lockPersonTries,
  recordWrongCode,
  takeCreateSlot,
} from "./signup-throttle";
import {
  assertVaultUsableForAgents,
  requireAgentVault,
} from "./vault-agent-rule";

/**
 * A sign-up an agent starts for itself. The agent asks for a short code and
 * a poll token, shows its person the code and a link, and polls. A
 * signed-in person types the code, picks a vault and approves. The agent's
 * next poll then makes the agent and hands over its credential, once.
 *
 * What keeps it safe:
 *
 * - The code alone gives nothing. It is read only for a signed-in person,
 *   and the credential goes only to the holder of the poll token, which the
 *   person never sees.
 * - Neither the code nor the poll token is stored: the row holds a keyed
 *   hash of each. No credential is stored either, because the agent is made
 *   in the same transaction that hands it over.
 * - The row names no organization until a person approves it. The vault is
 *   the one that person picks among those they can use.
 * - Wrong codes are counted per person and new sign-ups per address.
 *
 * Nothing here logs a code, a poll token or a credential. A sign-up is
 * logged by its id.
 */

const log = logger.child({ component: "agent-signup" });

/** 20 letters: no vowels, so no words, and none that looks like another. */
export const USER_CODE_ALPHABET = "BCDFGHJKLMNPQRSTVWXZ";
export const USER_CODE_LENGTH = 8;

/** How long a sign-up lives, from its start to the collect. */
export const SIGNUP_LIFETIME_MS = 15 * 60 * 1000;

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

/** A label of its own, so a code's hash is never a credential's. */
const userCodeHash = (code: string): string =>
  hashCredential(`agent-signup-code:${code}`);

const isRuntime = (value: string): value is AgentRuntime =>
  AGENT_RUNTIMES.some((runtime) => runtime === value);

export interface StartSignupInput {
  name?: string;
  runtime: AgentRuntime;
  /** Which agent this is, as it says itself. It never decides access. */
  kind?: string;
  /** The caller's address, for the limit on new sign-ups. */
  address: string;
}

/** What the agent gets back. The code and the token exist only here. */
export interface StartedSignup {
  id: string;
  userCode: string;
  pollToken: string;
  expiresAt: Date;
  interval: number;
}

export type StartSignupResult =
  | { kind: "started"; signup: StartedSignup }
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
 * Starts a sign-up. Counted against the caller's address first: a refused
 * call writes no sign-up.
 */
export const startSignup = async (
  input: StartSignupInput,
  now: Date = new Date(),
): Promise<StartSignupResult> => {
  const slot = await db.$transaction((tx) =>
    takeCreateSlot(tx, input.address, now),
  );
  if (!slot.allowed) {
    return { kind: "rate_limited", retryAfterSeconds: slot.retryAfterSeconds };
  }
  const pollToken = `${POLL_TOKEN_PREFIX}${encodeSecret(randomBytes(32))}`;
  const expiresAt = new Date(now.getTime() + SIGNUP_LIFETIME_MS);
  // Two live sign-ups cannot share a code: the column is unique. A clash is
  // about one in a billion per live sign-up, and a new code settles it.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const code = makeUserCode();
    try {
      const row = await db.agentSignup.create({
        data: {
          userCodeHash: userCodeHash(code),
          pollTokenHash: hashCredential(pollToken),
          name: input.name ?? null,
          runtime: input.runtime,
          kind: input.kind ?? null,
          pollIntervalSeconds: POLL_INTERVAL_SECONDS,
          expiresAt,
          createdAt: now,
        },
        select: { id: true },
      });
      log.info({ signupId: row.id }, "agent sign-up started");
      return {
        kind: "started",
        signup: {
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
  throw new Error("agent sign-up: no free code after 4 tries");
};

/** The signed-in person who types a code. */
export interface SignupPerson {
  userId: string;
  userEmail: string;
  organizationId: string;
}

/** What the person is shown before they decide. Never the code. */
export interface SignupView {
  id: string;
  name: string | null;
  runtime: string;
  expiresAt: Date;
}

export type CodeResult<T> =
  | { kind: "ok"; value: T }
  /** Not a live code. Counted against the person. */
  | { kind: "wrong" }
  | { kind: "locked"; retryAfterSeconds: number };

const signupSelect = {
  id: true,
  name: true,
  runtime: true,
  status: true,
  expiresAt: true,
} satisfies Prisma.AgentSignupSelect;

type SignupRow = Prisma.AgentSignupGetPayload<{ select: typeof signupSelect }>;

/**
 * Runs `act` on the pending sign-up the typed code names, with the
 * person's tries taken one at a time. A code that is not live (never
 * issued, expired, decided already, or not the sign-up in the path) is
 * one wrong try, and all of them read the same from outside.
 *
 * `act` throws to refuse a right code (a vault the person cannot use): that
 * is not a wrong try, and the transaction rolls back with nothing counted.
 */
const withTypedCode = async <T>(
  person: SignupPerson,
  typed: string,
  expectedId: string | null,
  now: Date,
  act: (tx: Prisma.TransactionClient, row: SignupRow) => Promise<T>,
): Promise<CodeResult<T>> =>
  db.$transaction(async (tx): Promise<CodeResult<T>> => {
    const tries = await lockPersonTries(tx, person.userId, now);
    if (!tries.allowed) {
      return { kind: "locked", retryAfterSeconds: tries.retryAfterSeconds };
    }
    const code = normalizeUserCode(typed);
    const found = code
      ? await tx.agentSignup.findUnique({
          where: { userCodeHash: userCodeHash(code) },
          select: { id: true },
        })
      : null;
    // The row is locked before it is read for good, so an approval and a
    // denial that arrive together decide it once.
    if (found) {
      await tx.$queryRaw`SELECT id FROM agent_signups WHERE id = ${found.id} FOR UPDATE`;
    }
    const row = found
      ? await tx.agentSignup.findUnique({
          where: { id: found.id },
          select: signupSelect,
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

const toView = (row: SignupRow): SignupView => ({
  id: row.id,
  name: row.name,
  runtime: row.runtime,
  expiresAt: row.expiresAt,
});

/** Looks a typed code up, for the screen that asks the person to decide. */
export const verifySignupCode = (
  person: SignupPerson,
  typed: string,
  now: Date = new Date(),
): Promise<CodeResult<SignupView>> =>
  withTypedCode(person, typed, null, now, async (_tx, row) => toView(row));

/**
 * Approves a sign-up for one vault. Every check the create makes is made
 * here first, so the person hears of a problem while they are looking:
 * the vault must be one they can use (`NOT_FOUND` otherwise, as for a vault
 * that does not exist), it must take agents, the proposed name must be
 * free, and the build's limit on agents must have room. The agent itself
 * is made when the poll token's holder collects, which checks again.
 *
 * The checks read on their own connections, so they run before the code's
 * transaction opens: inside it, each approval would hold one connection and
 * wait for another. The name check needs the sign-up's name, so it runs
 * inside, on the transaction.
 */
export const approveSignup = async (
  person: SignupPerson,
  signupId: string,
  typed: string,
  vaultId: string,
  now: Date = new Date(),
): Promise<CodeResult<SignupView>> => {
  const { organizationId, userId } = person;
  await assertVaultUsableForAgents(
    { userId, organizationId, scope: "session" },
    vaultId,
  );
  await requireAgentVault(organizationId, vaultId);
  await getResourceHooks().beforeCreateAgent(organizationId, vaultId);
  return withTypedCode(person, typed, signupId, now, async (tx, row) => {
    if (
      row.name !== null &&
      (await agentNameTakenInTx(tx, organizationId, vaultId, row.name, now))
    ) {
      throw new ServiceError(
        "CONFLICT",
        "An agent with this name is already connected to this vault.",
      );
    }
    await tx.agentSignup.update({
      where: { id: row.id },
      data: {
        status: STATUS.approved,
        organizationId,
        vaultId,
        decidedByUserId: userId,
        decidedByUserEmail: person.userEmail,
        decidedAt: now,
      },
    });
    log.info(
      { signupId: row.id, organizationId, vaultId, userId },
      "agent sign-up approved",
    );
    return toView(row);
  });
};

/** Denies a sign-up. It makes nothing, and the code is spent. */
export const denySignup = (
  person: SignupPerson,
  signupId: string,
  typed: string,
  now: Date = new Date(),
): Promise<CodeResult<SignupView>> =>
  withTypedCode(person, typed, signupId, now, async (tx, row) => {
    await tx.agentSignup.update({
      where: { id: row.id },
      data: {
        status: STATUS.denied,
        decidedByUserId: person.userId,
        decidedByUserEmail: person.userEmail,
        decidedAt: now,
      },
    });
    log.info(
      { signupId: row.id, userId: person.userId },
      "agent sign-up denied",
    );
    return toView(row);
  });

export type PollResult =
  /** No such sign-up, or not its poll token. One answer for both. */
  | { kind: "invalid" }
  | { kind: "pending" }
  | { kind: "slow_down"; interval: number }
  | { kind: "denied" }
  | { kind: "expired" }
  | { kind: "agent"; agent: ConnectedAgent };

type PollStep =
  | Exclude<PollResult, { kind: "invalid" | "agent" }>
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
  decidedByUserId: true,
  decidedByUserEmail: true,
  pollIntervalSeconds: true,
  lastPolledAt: true,
} satisfies Prisma.AgentSignupSelect;

type PollRow = Prisma.AgentSignupGetPayload<{ select: typeof pollSelect }>;

/**
 * One poll's place in the sign-up, read and written with the row locked,
 * so two polls that arrive together are taken in turn: the second comes
 * too soon after the first.
 */
const stepPoll = (signupId: string, now: Date): Promise<PollStep> =>
  db.$transaction(async (tx): Promise<PollStep> => {
    await tx.$queryRaw`SELECT id FROM agent_signups WHERE id = ${signupId} FOR UPDATE`;
    const row = await tx.agentSignup.findUnique({
      where: { id: signupId },
      select: pollSelect,
    });
    // Deleted by the clean-up since the token was checked: it had expired.
    if (!row) return { kind: "expired" };
    // A sign-up is used once: after the collect it is over for good.
    if (row.status === STATUS.used) return { kind: "expired" };
    if (row.status === STATUS.denied) return { kind: "denied" };
    if (row.expiresAt.getTime() <= now.getTime()) return { kind: "expired" };
    const tooSoon =
      row.lastPolledAt !== null &&
      now.getTime() - row.lastPolledAt.getTime() <
        row.pollIntervalSeconds * 1000;
    if (tooSoon) {
      const interval = row.pollIntervalSeconds + POLL_SLOW_DOWN_SECONDS;
      await tx.agentSignup.update({
        where: { id: signupId },
        data: { pollIntervalSeconds: interval, lastPolledAt: now },
      });
      return { kind: "slow_down", interval };
    }
    await tx.agentSignup.update({
      where: { id: signupId },
      data: { lastPolledAt: now },
    });
    return row.status === STATUS.approved
      ? { kind: "collect" }
      : { kind: "pending" };
  });

/** The approval's own columns, all set by `approveSignup` together. */
const approvalOf = (row: PollRow) =>
  row.organizationId !== null &&
  row.vaultId !== null &&
  row.decidedByUserId !== null &&
  row.decidedByUserEmail !== null &&
  isRuntime(row.runtime)
    ? {
        organizationId: row.organizationId,
        vaultId: row.vaultId,
        userId: row.decidedByUserId,
        userEmail: row.decidedByUserEmail,
        runtime: row.runtime,
      }
    : null;

/**
 * Makes the approved agent and marks the sign-up used, in one transaction:
 * a credential exists only in an answer that reached the poll token's
 * holder. The person who approved is checked again, since up to 15 minutes
 * have passed: they must still be able to use the vault, and the audit row
 * the create writes is refused for anyone who is no longer an active
 * member, which rolls the create back.
 *
 * Any refusal ends the sign-up (the agent hears `access_denied`), so a
 * sign-up never stays half done. A database error is thrown as it is: the
 * sign-up stays approved and the next poll tries again.
 */
const collect = async (signupId: string, now: Date): Promise<PollResult> => {
  const row = await db.agentSignup.findUnique({
    where: { id: signupId },
    select: pollSelect,
  });
  const approval = row ? approvalOf(row) : null;
  if (!row || !approval) return { kind: "denied" };
  const { organizationId, vaultId, userId, userEmail, runtime } = approval;
  try {
    await assertVaultUsableForAgents(
      { userId, organizationId, scope: "session" },
      vaultId,
    );
    await getResourceHooks().beforeCreateAgent(organizationId, vaultId);
    return await db.$transaction(async (tx): Promise<PollResult> => {
      const [locked] = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM agent_signups WHERE id = ${signupId} FOR UPDATE`;
      // Collected by another poll since this one's turn.
      if (locked?.status !== STATUS.approved) return { kind: "expired" };
      const made = await connectAgentInTx(
        tx,
        {
          organizationId,
          vaultId,
          name: row.name ?? undefined,
          runtime,
          kind: row.kind ?? undefined,
          creator: { kind: "signup", userId, userEmail, signupId },
        },
        now,
      );
      // Only a connect token's create can come back refused.
      if (!made.ok) throw new ServiceError("FORBIDDEN", "Not allowed.");
      await tx.agentSignup.update({
        where: { id: signupId },
        data: { status: STATUS.used, agentId: made.agent.id },
      });
      log.info(
        { signupId, agentId: made.agent.id, organizationId, vaultId },
        "agent sign-up collected",
      );
      return { kind: "agent", agent: made.agent };
    });
  } catch (err) {
    if (!(err instanceof ServiceError)) throw err;
    await db.agentSignup.updateMany({
      where: { id: signupId, status: STATUS.approved },
      data: { status: STATUS.denied },
    });
    log.warn(
      { signupId, organizationId, vaultId, reason: err.code },
      "agent sign-up could not be collected",
    );
    return { kind: "denied" };
  }
};

/** A hash no token has, compared so that a missing row costs the same. */
const NO_ROW_HASH = "0".repeat(64);

/** One poll by the agent. Only the poll token's holder gets past `invalid`. */
export const pollSignup = async (
  signupId: string,
  pollToken: string,
  now: Date = new Date(),
): Promise<PollResult> => {
  const row = await db.agentSignup.findUnique({
    where: { id: signupId },
    select: { pollTokenHash: true },
  });
  const matches = verifyCredential(
    pollToken,
    row?.pollTokenHash ?? NO_ROW_HASH,
  );
  if (!row || !matches) return { kind: "invalid" };
  const step = await stepPoll(signupId, now);
  return step.kind === "collect" ? collect(signupId, now) : step;
};

/**
 * Deletes the sign-ups whose time is over, whatever their state, and the
 * counters nothing needs any more. An agent a sign-up made is not touched:
 * the row only pointed at it.
 */
export const deleteExpiredSignups = async (
  now: Date = new Date(),
): Promise<number> => {
  const { count } = await db.agentSignup.deleteMany({
    where: { expiresAt: { lte: now } },
  });
  await deleteStaleThrottles(db, now);
  return count;
};

const HOUR_MS = 60 * 60 * 1000;

/**
 * The hourly clean-up, started once by the api-server: shortly after boot,
 * then every hour. Timers are unref'd so they never hold the process.
 */
export const startSignupCleanup = (): (() => void) => {
  const run = () =>
    deleteExpiredSignups()
      .then((count) => {
        if (count > 0) log.info({ count }, "expired agent sign-ups deleted");
      })
      .catch((err: unknown) =>
        log.error({ err }, "agent sign-up clean-up failed"),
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
