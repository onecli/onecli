import { randomBytes } from "node:crypto";
import { db } from "@onecli/db";
import type { Prisma } from "@onecli/db";
import { countedAddress } from "../lib/client-address";
import {
  credentialHashCandidates,
  encodeSecret,
  hashCredential,
} from "../lib/credentials";
import { flushGatewayCache } from "../lib/gateway-invalidate";
import { logger } from "../lib/logger";
import { mcpOrigin } from "../lib/public-origins";
import { deleteStaleCounters, takeSlot } from "../lib/throttle-counter";
import { mcpAppLabelOf, OTHER_MCP_APP, type McpAppLabel } from "../mcp/apps";
import {
  listsReturnAddress,
  readClientDocument,
  type ClientDocument,
} from "../mcp/client-document";
import { provesChallenge } from "../mcp/pkce";
import { getResourceHooks } from "../providers/hooks/resource-hooks";
import { resolveSessionServices } from "./agent-session-access";
import { starterMayUseVault } from "./agent-session-auth";
import { endMcpSessionsInTx } from "./agent-session-end";
import {
  MAX_SESSION_NAME_LENGTH,
  sessionEndOf,
  startAgentSessionInTx,
  type PersonSessionCaller,
  type SessionEnd,
} from "./agent-session-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditTx,
} from "./audit-service";
import { ServiceError } from "./errors";
import { holdMcpAppAllowedInTx } from "./mcp-app-service";
import { assertVaultAccess } from "./vault-service";

/**
 * A chat app's sign-in over MCP, as one row of `mcp_authorizations`.
 *
 * 1. The app sends the person's browser here with its request. It is stored
 *    (`storeMcpAuthorization`), checked for shape only.
 * 2. The person, signed in, is shown it (`getMcpAuthorization`). Only now is
 *    the app's identity document read and the return address checked
 *    against it, so nobody is ever sent to an address the app did not list.
 * 3. They approve it for one vault, its services and an end
 *    (`approveMcpAuthorization`), or deny it. An approval makes a one-time
 *    code, kept as a hash, and sends it to the app through the browser.
 * 4. The app trades the code and its proof for a token
 *    (`redeemMcpAuthorizationCode`). The agent session starts then, and the
 *    token is that session's own. No token is ever stored.
 *
 * A code used a second time ends the session it started: only a copy of the
 * code can do that, or an app whose first answer was lost, and either way
 * the token it made is one nobody should keep.
 */

/** How long a person has to decide on a request. */
const REQUEST_MS = 30 * 60 * 1000;
/** How long an app has to trade its code. */
const CODE_MS = 60 * 1000;
/** A chat app's session when the person names no end: 30 days. */
export const DEFAULT_MCP_SESSION_SECONDS = 30 * 24 * 60 * 60;

/** What an app sent, each part already checked for its shape. */
export interface McpAuthorizationRequest {
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  /** The vault whose own address the app connects to. null: the main one. */
  resourceVaultId: string | null;
}

/**
 * Requests one client address may store in an hour. A request is a person's
 * browser sent here by a chat app, so an address is one person, or an office
 * behind one address on the day it starts using a chat app: 120 leaves room
 * for that and still stops a loop from filling the table.
 */
const REQUESTS = { limit: 120, windowMs: 60 * 60 * 1000 };
const REQUEST_PREFIX = "mcp-authorize-from:";

/** The address is never stored: its keyed hash is. */
const requestCounter = (address: string): string =>
  `${REQUEST_PREFIX}${hashCredential(`mcp-address:${countedAddress(address)}`)}`;

/** A stored request's id, or how long its address must wait. */
export type StoredMcpAuthorization =
  | { id: string }
  | { retryAfterSeconds: number };

/**
 * Stores a request and answers its id, which names the page that shows it.
 * Counted against the address it came from, since anyone can send one.
 */
export const storeMcpAuthorization = (
  request: McpAuthorizationRequest,
  address: string,
  now: Date = new Date(),
): Promise<StoredMcpAuthorization> =>
  db.$transaction(async (tx) => {
    const slot = await takeSlot(tx, requestCounter(address), REQUESTS, now);
    if (!slot.allowed) return { retryAfterSeconds: slot.retryAfterSeconds };
    return tx.mcpAuthorization.create({
      data: { ...request, expiresAt: new Date(now.getTime() + REQUEST_MS) },
      select: { id: true },
    });
  });

/**
 * One answer for a request that does not exist, ran out, or was decided
 * already: the page never says which.
 */
const requestOver = () =>
  new ServiceError(
    "NOT_FOUND",
    "This sign-in request is over. Go back to the app and connect again.",
  );

/** A request nobody has decided on yet, still in its time. */
const findPending = async (id: string, now: Date) => {
  const request = await db.mcpAuthorization.findFirst({
    where: { id, approvedAt: null, expiresAt: { gt: now } },
    select: {
      id: true,
      clientId: true,
      redirectUri: true,
      state: true,
      resourceVaultId: true,
      expiresAt: true,
    },
  });
  if (!request) throw requestOver();
  return request;
};

/** Why a request cannot be shown or decided, beside the sentence. */
export const MCP_AUTHORIZATION_ISSUES = {
  appUnreachable: "app_unreachable",
  appInvalid: "app_invalid",
  returnAddressNotListed: "return_address_not_listed",
  otherVault: "other_vault",
} as const;

const refused = (field: string, issue: string, message: string) =>
  new ServiceError("UNPROCESSABLE", message, [{ field, issue, message }]);

/**
 * The app's identity document, with the request's return address on its
 * list. Asked before anything is shown and again before anything is
 * decided: the address a person is sent to is always one the app's own
 * document listed within the last few minutes (`client-document.ts` keeps
 * a read that long).
 */
const provenApp = async (request: {
  clientId: string;
  redirectUri: string;
}): Promise<ClientDocument> => {
  const answer = await readClientDocument(request.clientId);
  if (!answer.ok) {
    throw answer.issue === "unreachable"
      ? refused(
          "clientId",
          MCP_AUTHORIZATION_ISSUES.appUnreachable,
          "OneCLI could not reach this app to check it. Connect again from the app.",
        )
      : refused(
          "clientId",
          MCP_AUTHORIZATION_ISSUES.appInvalid,
          "This app did not say who it is in a way OneCLI can check, so it cannot connect.",
        );
  }
  if (!listsReturnAddress(answer.document, request.redirectUri)) {
    throw refused(
      "redirectUri",
      MCP_AUTHORIZATION_ISSUES.returnAddressNotListed,
      "This request would send you to an address the app does not list as its own, so OneCLI stopped it.",
    );
  }
  return answer.document;
};

/**
 * The app's return address with an answer on it. Every answer names this
 * server (`iss`, RFC 9207), so an app that talks to several sign-in servers
 * knows which one sent it.
 */
const returnTo = (
  request: { redirectUri: string; state: string | null },
  answer: { code: string } | { error: string },
): string => {
  const url = new URL(request.redirectUri);
  for (const [name, value] of Object.entries(answer)) {
    url.searchParams.set(name, value);
  }
  if (request.state !== null) url.searchParams.set("state", request.state);
  url.searchParams.set("iss", mcpOrigin());
  return url.toString();
};

/** A request as the person who decides on it reads it. */
export interface McpAuthorizationView {
  id: string;
  app: McpAppLabel;
  /**
   * The name an app OneCLI does not know gives itself: its own claim, shown
   * as plain text beside the host. null for an app OneCLI knows.
   */
  claimedName: string | null;
  /** The host the person is sent back to. */
  returnHost: string;
  /** The one vault this request is for. null: the person picks. */
  vaultId: string | null;
  expiresAt: Date;
}

export const getMcpAuthorization = async (
  id: string,
  now: Date = new Date(),
): Promise<McpAuthorizationView> => {
  const request = await findPending(id, now);
  const document = await provenApp(request);
  const app = mcpAppLabelOf(request.clientId);
  return {
    id: request.id,
    app,
    claimedName: app.id === OTHER_MCP_APP ? document.claimedName : null,
    returnHost: new URL(request.redirectUri).host,
    vaultId: request.resourceVaultId,
    expiresAt: request.expiresAt,
  };
};

/** What a person approves: a vault they can use, its services, and an end. */
export interface McpApproval {
  vaultId: string;
  services: "all" | readonly string[];
  /** Unset: 30 days. */
  end?: SessionEnd;
}

/** Where to send the person's browser once they decided. */
export interface McpDecision {
  redirectTo: string;
}

/**
 * Approves a request for one vault of the caller's organization. Nothing
 * starts yet: the answer carries a one-time code to the app, and the
 * session starts when the app trades it. Approving twice is refused.
 *
 * No audit row is written here or on a denial: neither makes anything that
 * lasts. The session is audited when it starts, with the person who
 * approved it and the app (`redeemMcpAuthorizationCode`).
 */
export const approveMcpAuthorization = async (
  caller: PersonSessionCaller,
  id: string,
  approval: McpApproval,
  now: Date = new Date(),
): Promise<McpDecision> => {
  const { organizationId } = caller;
  const { vaultId } = approval;
  await assertVaultAccess(caller, vaultId);
  const sessionExpiresAt = sessionEndOf(
    approval.end ?? { in: DEFAULT_MCP_SESSION_SECONDS },
    now,
  );
  const request = await findPending(id, now);
  await provenApp(request);
  if (request.resourceVaultId !== null && request.resourceVaultId !== vaultId) {
    throw refused(
      "vaultId",
      MCP_AUTHORIZATION_ISSUES.otherVault,
      "The app connected to another vault's address. Approve it for that vault.",
    );
  }
  const code = encodeSecret(randomBytes(32));
  await db.$transaction(async (tx) => {
    const app = mcpAppLabelOf(request.clientId);
    await holdMcpAppAllowedInTx(tx, organizationId, app.id);
    // Both are asked again when the session starts. Asked here too, so the
    // person reads a refusal on this page and not as an error in the app.
    await resolveSessionServices(
      tx,
      organizationId,
      vaultId,
      approval.services,
    );
    await getResourceHooks().beforeStartAgentSession(tx, organizationId, now);
    const { count } = await tx.mcpAuthorization.updateMany({
      // Said again in the write: of two approvals that cross, one finds
      // the request decided.
      where: { id, approvedAt: null, expiresAt: { gt: now } },
      data: {
        approvedAt: now,
        userId: caller.userId,
        organizationId,
        vaultId,
        allServices: approval.services === "all",
        serviceIds: approval.services === "all" ? [] : [...approval.services],
        sessionExpiresAt,
        codeHash: hashCredential(code),
        codeExpiresAt: new Date(now.getTime() + CODE_MS),
      },
    });
    if (count === 0) throw requestOver();
  });
  return { redirectTo: returnTo(request, { code }) };
};

/** Denies a request: it is deleted, and the app is told the person said no. */
export const denyMcpAuthorization = async (
  id: string,
  now: Date = new Date(),
): Promise<McpDecision> => {
  const request = await findPending(id, now);
  await provenApp(request);
  const { count } = await db.mcpAuthorization.deleteMany({
    where: { id, approvedAt: null },
  });
  if (count === 0) throw requestOver();
  return { redirectTo: returnTo(request, { error: "access_denied" }) };
};

/**
 * Why a code was not traded, in the words the token endpoint answers
 * (RFC 6749 §5.2, and RFC 8707 §2 for `invalid_target`).
 */
export class McpGrantRefused extends Error {
  readonly error: "invalid_grant" | "invalid_target";

  constructor(error: McpGrantRefused["error"], description: string) {
    super(description);
    this.error = error;
    this.name = "McpGrantRefused";
  }
}

/** One answer for every code that cannot be traded: it never says why. */
const codeRefused = () =>
  new McpGrantRefused(
    "invalid_grant",
    "The code is not valid, was used already, or ran out. Connect again.",
  );

/** What an app sends to trade its code. */
export interface McpCodeTrade {
  code: string;
  codeVerifier: string;
  clientId: string;
  /**
   * The return address again, from an app that sends it. OAuth 2.1 dropped
   * it from this step: the proof ties the code to the app that asked.
   */
  redirectUri: string | null;
  /** The endpoint the app names, when it names one. */
  resource: { vaultId: string | null } | null;
}

/** A new session's token, and how long it works. null: until it is ended. */
export interface McpToken {
  token: string;
  expiresInSeconds: number | null;
}

/** The approval on a row, with nothing unset. null: the row holds none. */
const approvalOf = (row: {
  userId: string | null;
  organizationId: string | null;
  vaultId: string | null;
  codeExpiresAt: Date | null;
}) =>
  row.userId && row.organizationId && row.vaultId && row.codeExpiresAt
    ? {
        userId: row.userId,
        organizationId: row.organizationId,
        vaultId: row.vaultId,
        codeExpiresAt: row.codeExpiresAt,
      }
    : null;

/** A code's row, held until the transaction ends: one trade at a time. */
const holdGrant = async (tx: Prisma.TransactionClient, id: string) => {
  await tx.$queryRaw`
    SELECT id FROM mcp_authorizations WHERE id = ${id} FOR UPDATE`;
  const row = await tx.mcpAuthorization.findUnique({
    where: { id },
    select: {
      clientId: true,
      redirectUri: true,
      codeChallenge: true,
      resourceVaultId: true,
      userId: true,
      organizationId: true,
      vaultId: true,
      allServices: true,
      serviceIds: true,
      sessionExpiresAt: true,
      codeExpiresAt: true,
      redeemedAt: true,
      agentSessionId: true,
    },
  });
  const approval = row && approvalOf(row);
  if (!row || !approval) throw codeRefused();
  return { ...row, ...approval };
};

type Grant = Awaited<ReturnType<typeof holdGrant>>;

/** Whether this trade is the app's own, in time, for what was approved. */
const assertTradeMatches = (
  grant: Grant,
  trade: McpCodeTrade,
  now: Date,
): void => {
  if (
    grant.codeExpiresAt.getTime() <= now.getTime() ||
    grant.clientId !== trade.clientId ||
    (trade.redirectUri !== null && grant.redirectUri !== trade.redirectUri) ||
    !provesChallenge(trade.codeVerifier, grant.codeChallenge)
  ) {
    throw codeRefused();
  }
  if (trade.resource && trade.resource.vaultId !== grant.resourceVaultId) {
    throw new McpGrantRefused(
      "invalid_target",
      "The code was approved for another address.",
    );
  }
};

/**
 * Starts the session a code was approved for, in the name of the person
 * who approved it. Everything the approval rested on is asked again: that
 * person can still use the vault (`starterMayUse`, asked before the
 * transaction: it reads outside it), their organization still lets the app
 * connect, and the services are still the vault's.
 */
const startApprovedSession = async (
  tx: Prisma.TransactionClient,
  grant: Grant,
  starterMayUse: boolean,
  now: Date,
) => {
  const { organizationId, vaultId, userId } = grant;
  const person = await tx.user.findUnique({
    where: { id: userId },
    select: { email: true },
  });
  if (!person || !starterMayUse) throw codeRefused();
  const app = mcpAppLabelOf(grant.clientId);
  await holdMcpAppAllowedInTx(tx, organizationId, app.id);
  const session = await startAgentSessionInTx(
    tx,
    {
      organizationId,
      vaultId,
      name: app.name.slice(0, MAX_SESSION_NAME_LENGTH),
      expiresAt: grant.sessionExpiresAt,
      starter: { via: "mcp", userId, mcpClient: grant.clientId },
      services: await resolveSessionServices(
        tx,
        organizationId,
        vaultId,
        grant.allServices ? "all" : grant.serviceIds,
      ),
    },
    now,
  );
  return { session, userEmail: person.email };
};

/**
 * Trades a code for the token of a new agent session. A code is traded
 * once. A second trade ends the session the first one started and is
 * refused, whatever else it sent.
 */
export const redeemMcpAuthorizationCode = async (
  trade: McpCodeTrade,
  now: Date = new Date(),
): Promise<McpToken> => {
  const found = await db.mcpAuthorization.findFirst({
    where: { codeHash: { in: credentialHashCandidates(trade.code) } },
    select: { id: true, organizationId: true, vaultId: true, userId: true },
  });
  if (!found) throw codeRefused();
  // What an approval wrote never changes, so it is read before the lock.
  // Asked here because the access check reads outside any transaction: a
  // trade must not wait for a second connection while it holds its row.
  const { organizationId, vaultId, userId } = found;
  const starterMayUse =
    organizationId !== null && vaultId !== null && userId !== null
      ? await starterMayUseVault({
          organizationId,
          vaultId,
          startedByUserId: userId,
          startedByIdentityId: null,
        })
      : false;
  const outcome = await withAuditTx(
    async (tx) => {
      const grant = await holdGrant(tx, found.id);
      if (grant.redeemedAt) {
        const ended = await endMcpSessionsInTx(
          tx,
          grant.organizationId,
          grant.agentSessionId ? [grant.agentSessionId] : [],
          now,
          "mcp_code_reused",
        );
        return { reused: true as const, ended };
      }
      assertTradeMatches(grant, trade, now);
      const started = await startApprovedSession(
        tx,
        grant,
        starterMayUse,
        now,
      ).catch((err: unknown) => {
        // A refusal of the start (the app turned off, the plan's limit, a
        // service gone) is the code's refusal, in the same sentence.
        if (err instanceof ServiceError) {
          throw new McpGrantRefused("invalid_grant", err.message);
        }
        throw err;
      });
      await tx.mcpAuthorization.update({
        where: { id: found.id },
        data: { redeemedAt: now, agentSessionId: started.session.id },
      });
      return { reused: false as const, grant, ...started };
    },
    (result) =>
      result.reused
        ? null
        : {
            organizationId: result.grant.organizationId,
            workspaceId: result.grant.vaultId,
            userId: result.grant.userId,
            userEmail: result.userEmail,
            action: AUDIT_ACTIONS.CREATE,
            resource: AUDIT_RESOURCES.AGENT_SESSION,
            source: AUDIT_SOURCE.API,
            // Ids and names only: never the token or the code.
            metadata: {
              sessionId: result.session.id,
              name: result.session.name,
              vaultId: result.grant.vaultId,
              tokenId: result.session.tokenId,
              expiresAt: result.session.expiresAt?.toISOString() ?? null,
              services: result.grant.allServices ? "all" : "chosen",
              serviceCount: result.session.serviceCount,
              via: "mcp",
              mcpClient: result.grant.clientId,
            },
          },
  );
  if (outcome.reused) {
    // The ended sessions wrote their own rows (`endMcpSessionsInTx`). The
    // gateway is told here, after the commit.
    await Promise.all(
      outcome.ended.endedSessionVaultIds.map((workspaceId) =>
        flushGatewayCache({ workspaceId }),
      ),
    );
    throw codeRefused();
  }
  const { token, expiresAt } = outcome.session;
  return {
    token,
    expiresInSeconds: expiresAt
      ? Math.ceil((expiresAt.getTime() - now.getTime()) / 1000)
      : null,
  };
};

/** Rows are deleted this long after their request ran out. */
const CLEANUP_AGE_MS = 60 * 60 * 1000;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;

/**
 * One run of the clean-up: deletes every row whose request ran out over an
 * hour ago, decided or not, and the address counters whose hour is over. A
 * row holds no secret, only a code's hash, so this is housekeeping. Until
 * its row goes, a traded code can still be caught being used twice.
 */
export const runMcpAuthorizationCleanup = async (
  now: Date = new Date(),
): Promise<number> => {
  const { count } = await db.mcpAuthorization.deleteMany({
    where: { expiresAt: { lt: new Date(now.getTime() - CLEANUP_AGE_MS) } },
  });
  await deleteStaleCounters(
    db,
    { prefix: REQUEST_PREFIX, windowMs: REQUESTS.windowMs },
    now,
  );
  return count;
};

/**
 * The clean-up, started once by the api-server: shortly after boot, then
 * every hour. Timers are unref'd so they never hold the process. The log
 * line holds a count only.
 */
export const startMcpAuthorizationCleanup = (): (() => void) => {
  const run = () =>
    runMcpAuthorizationCleanup()
      .then((deleted) => {
        if (deleted > 0) {
          logger.info({ deleted }, "mcp sign-in clean-up: old requests gone");
        }
      })
      .catch((err: unknown) =>
        logger.error({ err }, "mcp sign-in clean-up failed"),
      );
  const first = setTimeout(run, 180_000);
  first.unref();
  const interval = setInterval(run, CLEANUP_EVERY_MS);
  interval.unref();
  return () => {
    clearTimeout(first);
    clearInterval(interval);
  };
};
