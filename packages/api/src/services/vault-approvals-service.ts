import { db } from "@onecli/db";
import type { AuthContext } from "../providers/types";
import { LAST_SEEN_WINDOW_MS } from "../lib/last-seen-window";
import { alwaysAllowApprovals } from "./always-allow-service";
import {
  AUDIT_ACTIONS,
  AUDIT_RESOURCES,
  AUDIT_SOURCE,
  withAuditFirst,
} from "./audit-service";
import { ServiceError } from "./errors";
import {
  decideApprovalAtGateway,
  GatewayRefusedPersonError,
  listPendingApprovalsAtGateway,
  requireGatewayDoor,
  type GatewayPendingApproval,
} from "./gateway-approvals";
import { assertVaultAccess, usableVaultsWhere } from "./vault-service";
import { sessionNamesIn } from "./agent-session-live";
import { assertHeldCallsStand, heldCallStandings } from "./held-call-standing";

/**
 * Requests the gateway holds for a person's answer, read and answered by
 * the vaults a caller can use.
 *
 * The gateway is the only store. It answers one vault per call and checks
 * the caller again on its side. So every call here names one vault the
 * caller was checked against first. The call goes through the gateway's
 * door for the api and names the caller: no key is made, read or sent.
 * Where the door is not set up, a call is refused as unavailable.
 *
 * What is answered about a held request is what it asks for: method, host,
 * path and the gateway's own summary of it. The path comes with the
 * credentials of its query masked: the gateway masks them in the list it
 * gives here. Its headers and its body are
 * never read here: the client that reads the gateway drops them.
 */

/** The most vaults one list call asks the gateway about. */
export const APPROVAL_VAULTS_MAX = 50;
/**
 * The most vaults read to rank, the newest first. Vaults per organization
 * have no plan limit, so the read needs its own. Past it, the oldest are
 * not ranked and the answer says `truncated`.
 */
export const APPROVAL_VAULTS_SCANNED = 1000;
/** How many of those calls run at once. */
const GATEWAY_CALLS_AT_ONCE = 5;

export type ApprovalDecision =
  | "approve"
  | "deny"
  | "always_allow"
  | "approve_command";

/** The caller, as the approval calls need it. */
export type ApprovalCaller = Pick<
  AuthContext,
  "userId" | "userEmail" | "organizationId" | "scope" | "workspaceId"
>;

export interface ApprovalView {
  id: string;
  vaultId: string;
  sessionId: string | null;
  sessionName: string | null;
  /** The app the request is for, when the gateway knows it. */
  app: string | null;
  /** The service and tool an "always allow" would change. `null`: none. */
  serviceId: string | null;
  tool: string | null;
  /** The command line the call came from (`onecli exec`), as the agent
   * gave it. `null`: none, and `approve_command` is then refused. */
  command: string | null;
  /** true: the gateway could not keep the call and nothing waits for it.
   * `approve` is refused: its command is approved, or it is denied. */
  commandOnly: boolean;
  /** true: the request only reads, as the gateway judged it, so approving
   * its command covers that command's reads only. false: it covers every
   * call of the command to the same service, or there is no command. */
  commandReadsOnly: boolean;
  request: {
    method: string;
    host: string;
    path: string;
    /** The gateway's one line for what the request does. */
    action: string | null;
    /** Rows of the gateway's summary, or a row per record of a change to
     * records. `text`, since no answer field of this surface may be named
     * like a stored value. */
    details: { label: string; text: string }[];
  };
  createdAt: string | null;
  expiresAt: string | null;
  /** true: nothing waits on a connection. OneCLI kept the call and sends
   * it on approval, unless `commandOnly` (then nothing of it is kept).
   * false: the agent's connection waits. */
  kept: boolean;
  /** `sending`: approved and on its way. It can no longer be answered. */
  state: GatewayPendingApproval["state"];
  /** `unreachable`: the last approval could not reach the service. */
  sendFailure: GatewayPendingApproval["sendFailure"];
  status: "pending";
}

/** The gateway did not answer, or answered that it could not. */
export class GatewayUnavailableError extends Error {
  constructor(message = "The gateway did not answer. Try again.") {
    super(message);
    this.name = "GatewayUnavailableError";
  }
}

const toView = (
  vaultId: string,
  row: GatewayPendingApproval,
  /** Shown session names (`sessionNamesIn`). The gateway's name stands for a
   *  session gone since. */
  names: ReadonlyMap<string, string>,
): ApprovalView => {
  const sessionId = row.session?.id ?? null;
  return {
    id: row.id,
    vaultId,
    sessionId,
    sessionName:
      (sessionId === null ? undefined : names.get(sessionId)) ??
      (row.session?.name || null),
    app: row.app ?? null,
    serviceId: row.alwaysAllowTool?.serviceId ?? null,
    tool: row.alwaysAllowTool?.toolId ?? null,
    command: row.command ?? null,
    commandOnly: row.commandOnly,
    commandReadsOnly: row.commandReadsOnly,
    request: {
      method: row.method ?? "",
      host: row.host ?? "",
      path: row.path ?? "",
      action: row.summary?.action ?? null,
      details:
        row.displayDetails ??
        (row.summary?.details ?? []).map(({ label, value }) => ({
          label,
          text: value,
        })),
    },
    createdAt: row.createdAt ?? null,
    expiresAt: row.expiresAt ?? null,
    kept: row.kept,
    state: row.state,
    sendFailure: row.sendFailure,
    status: "pending",
  };
};

/**
 * The vaults a list with no vault named asks about: the ones the caller
 * can use that have an agent session (a vault with none holds no request), the
 * most recently used first, and no more than the cap.
 */
const vaultsToAsk = async (
  caller: ApprovalCaller,
): Promise<{ vaultIds: string[]; truncated: boolean }> => {
  const vaults = await db.workspace.findMany({
    where: {
      AND: [await usableVaultsWhere(caller), { agentSessions: { some: {} } }],
    },
    select: { id: true, createdAt: true },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: APPROVAL_VAULTS_SCANNED + 1,
  });
  if (vaults.length === 0) return { vaultIds: [], truncated: false };
  const scanned = vaults.slice(0, APPROVAL_VAULTS_SCANNED);
  const used = await db.requestLog.groupBy({
    by: ["workspaceId"],
    where: {
      workspaceId: { in: scanned.map((vault) => vault.id) },
      createdAt: { gte: new Date(Date.now() - LAST_SEEN_WINDOW_MS) },
    },
    _max: { createdAt: true },
  });
  const lastUsed = new Map(
    used.map((row) => [row.workspaceId, row._max.createdAt?.getTime() ?? 0]),
  );
  const ordered = scanned
    .map((vault) => ({
      id: vault.id,
      lastUsed: lastUsed.get(vault.id) ?? 0,
      createdAt: vault.createdAt.getTime(),
    }))
    .sort(
      (a, b) =>
        b.lastUsed - a.lastUsed ||
        b.createdAt - a.createdAt ||
        a.id.localeCompare(b.id, "en"),
    );
  return {
    vaultIds: ordered.slice(0, APPROVAL_VAULTS_MAX).map((vault) => vault.id),
    truncated:
      vaults.length > APPROVAL_VAULTS_SCANNED ||
      ordered.length > APPROVAL_VAULTS_MAX,
  };
};

/**
 * The caller on a vault they were already checked against, as the gateway
 * is asked.
 */
const actorOn = (caller: ApprovalCaller, vaultId: string) => ({
  workspaceId: vaultId,
  userId: caller.userId,
});

/**
 * The calls the gateway holds on one vault that still wait on a person,
 * asked in the name of `userId`.
 *
 * The person was checked against the vault by the caller. The gateway
 * checks them again on its side.
 * A gateway that did not answer, or refused the person, is
 * `GatewayUnavailableError`: never "nothing waits".
 */
const heldCallsWaiting = async (scope: {
  userId: string;
  organizationId: string;
  vaultId: string;
}): Promise<GatewayPendingApproval[]> => {
  const { userId, organizationId, vaultId } = scope;
  let rows: GatewayPendingApproval[];
  // Outside the catch below: no door is not "the gateway did not answer".
  requireGatewayDoor();
  try {
    rows = await listPendingApprovalsAtGateway({
      workspaceId: vaultId,
      userId,
    });
  } catch {
    throw new GatewayUnavailableError();
  }
  return callsThatStand({ organizationId, vaultId }, rows);
};

/**
 * Of the calls the gateway answered for one vault, the ones a person's
 * answer can still release.
 */
export const callsThatStand = async (
  scope: { organizationId: string; vaultId: string },
  rows: readonly GatewayPendingApproval[],
): Promise<GatewayPendingApproval[]> => {
  // The gateway answers the named vault only. A row that names another
  // vault is dropped, never shown under this one.
  const onVault = rows.filter(
    (row) => !row.workspaceId || row.workspaceId === scope.vaultId,
  );
  // A call whose session is over, or lost the service it uses, waits on
  // nobody: no answer can release it, so it is not shown or counted.
  const standings = await heldCallStandings(scope, onVault);
  return onVault.filter((row) => standings.get(row.id) === "stands");
};

/** The order of every list of held calls: newest first, then by id. */
export const newestHeldFirst = (
  a: { id: string; createdAt: string | null },
  b: { id: string; createdAt: string | null },
): number =>
  (b.createdAt ?? "").localeCompare(a.createdAt ?? "", "en") ||
  a.id.localeCompare(b.id, "en");

const pendingOn = async (
  caller: ApprovalCaller,
  vaultId: string,
): Promise<ApprovalView[]> => {
  const shown = await heldCallsWaiting({
    userId: caller.userId,
    organizationId: caller.organizationId,
    vaultId,
  });
  // Named as Activity names them, so a person's device reads with its
  // person.
  const names = await sessionNamesIn(
    caller.organizationId,
    [vaultId],
    shown.map((row) => row.session?.id ?? null),
  );
  return shown.map((row) => toView(vaultId, row, names));
};

/**
 * The requests waiting on one vault, or on every vault the caller can use.
 * A vault named is checked like reading that vault: `NOT_FOUND` outside
 * the caller's organization, `FORBIDDEN` when they cannot use it.
 * `truncated`: more vaults than the cap, so some were not asked about.
 */
export const listVaultApprovals = async (
  caller: ApprovalCaller,
  vaultId: string | undefined,
): Promise<{ approvals: ApprovalView[]; truncated: boolean }> => {
  let vaultIds: string[];
  let truncated = false;
  if (vaultId) {
    await assertVaultAccess(caller, vaultId);
    vaultIds = [vaultId];
  } else {
    ({ vaultIds, truncated } = await vaultsToAsk(caller));
  }
  const approvals: ApprovalView[] = [];
  for (let i = 0; i < vaultIds.length; i += GATEWAY_CALLS_AT_ONCE) {
    // Every call of a batch ends before this answers or throws: a refusal
    // from one vault must not leave the others' calls running behind the
    // answer.
    const results = await Promise.allSettled(
      vaultIds
        .slice(i, i + GATEWAY_CALLS_AT_ONCE)
        .map((id) => pendingOn(caller, id)),
    );
    const failed = results.filter((result) => result.status === "rejected");
    const other = failed.find(
      (result) => !(result.reason instanceof GatewayUnavailableError),
    );
    if (other) throw other.reason;
    if (failed.length > 0) throw new GatewayUnavailableError();
    for (const result of results) {
      if (result.status === "fulfilled") approvals.push(...result.value);
    }
  }
  approvals.sort(newestHeldFirst);
  return { approvals, truncated };
};

const NOT_WAITING = "No such request is waiting on this vault.";
const cannotAnswer = () =>
  new ServiceError("FORBIDDEN", "You cannot answer requests on this vault.");
const SETTLED = "This request was already answered, or its time ran out.";
const NO_COMMAND =
  "This request has no command to approve. Approve it by itself.";
const COMMAND_ONLY =
  "OneCLI could not keep this request, so it cannot send it. Approve the command, or deny it.";

/**
 * Answers one held request on one vault. The vault is checked first, like
 * reading it. A request the gateway does not hold for that vault is
 * `NOT_FOUND`, whether it never existed or waits on another vault.
 *
 * `always_allow` also changes the permission that held the request, so the
 * next one of its kind is not held: the same change, the same refusals and
 * the same audit row as "always allow" has today.
 *
 * `approve_command` approves the command line the request came from
 * instead of the one call: the gateway lets that command's calls to the
 * same service through for one run, and ends the waiting requests of that
 * command the approval covers (reads only, when this request only reads:
 * `commandReadsOnly`). When this request waits on its open connection,
 * only the requests of that same run that wait on theirs go out, and the
 * ones the gateway kept stay waiting. A request that no longer waits is
 * `GONE`, as it is for a late `approve`.
 * Whoever may approve may do it. A request with no command is
 * `CONFLICT`, and nothing is decided.
 *
 * `approve_command` is audited, and `approve` and `deny` are not. Those two
 * answer one request a person saw, and the gateway keeps who answered it
 * on the request's own row in the request log. A command's approval lets
 * out calls nobody has seen yet.
 * The gateway makes it and it cannot be taken back, so its audit row is
 * written first and nothing is approved without one. An approval the
 * gateway then refuses is followed by a failure row. The rows hold ids,
 * never the command.
 *
 * A request the gateway could not keep (`commandOnly`) has nothing to
 * send: `approve` is `CONFLICT` and nothing is decided, and
 * `always_allow` is refused with 422 before anything changes. Its command
 * is approved, or it is denied.
 *
 * A request whose agent session is over, or no longer has the service it
 * uses, is `CONFLICT` for every decision, deny too: nothing is released
 * and the gateway is not asked. The gateway refuses it again on its side.
 */
export const decideVaultApproval = async (
  caller: ApprovalCaller,
  approvalId: string,
  input: { vaultId: string; decision: ApprovalDecision },
): Promise<{ id: string; vaultId: string; status: "approved" | "denied" }> => {
  await assertVaultAccess(caller, input.vaultId);
  const actor = actorOn(caller, input.vaultId);
  // Before anything is changed, and outside the catch below.
  requireGatewayDoor();

  if (input.decision === "always_allow") {
    const result = await alwaysAllowApprovals({
      workspaceId: input.vaultId,
      organizationId: caller.organizationId,
      userId: caller.userId,
      userEmail: caller.userEmail,
      approvalIds: [approvalId],
    });
    if (result.decided.includes(approvalId)) {
      return { id: approvalId, vaultId: input.vaultId, status: "approved" };
    }
    if (result.failed.includes(approvalId)) {
      throw new GatewayUnavailableError(
        "The permission was changed, but the request is still waiting. Allow it once.",
      );
    }
    throw new ServiceError("GONE", SETTLED);
  }

  // Read what the gateway holds, to know whose call this is. One it does
  // not hold for this vault goes on to the gateway, which says whether it
  // never existed or was answered.
  let held: GatewayPendingApproval[];
  try {
    held = (await listPendingApprovalsAtGateway(actor)).filter(
      (row) =>
        row.id === approvalId &&
        (!row.workspaceId || row.workspaceId === input.vaultId),
    );
  } catch (err) {
    if (err instanceof GatewayRefusedPersonError) throw cannotAnswer();
    throw new GatewayUnavailableError();
  }
  await assertHeldCallsStand(
    { organizationId: caller.organizationId, vaultId: input.vaultId },
    held,
  );

  const decision = input.decision;
  /** Asks the gateway, and throws what it would not do. */
  const decide = async (): Promise<void> => {
    let outcome: Awaited<ReturnType<typeof decideApprovalAtGateway>>["outcome"];
    try {
      ({ outcome } = await decideApprovalAtGateway({
        ...actor,
        approvalId,
        decision,
      }));
    } catch {
      throw new GatewayUnavailableError();
    }
    if (outcome === "not_found") {
      throw new ServiceError("NOT_FOUND", NOT_WAITING);
    }
    if (outcome === "already_settled") throw new ServiceError("GONE", SETTLED);
    if (outcome === "unauthorized") throw cannotAnswer();
    if (outcome === "no_command") {
      throw new ServiceError("CONFLICT", NO_COMMAND);
    }
    if (outcome === "command_only") {
      throw new ServiceError("CONFLICT", COMMAND_ONLY);
    }
  };

  if (decision === "approve_command") {
    const [request] = held;
    await withAuditFirst(
      {
        organizationId: caller.organizationId,
        workspaceId: input.vaultId,
        userId: caller.userId,
        userEmail: caller.userEmail,
        action: AUDIT_ACTIONS.UPDATE,
        resource: AUDIT_RESOURCES.AGENT_SESSION,
        source: AUDIT_SOURCE.API,
        metadata: {
          sessionId: request?.session?.id ?? null,
          vaultId: input.vaultId,
          approvalId,
          commandApproved: true,
          app: request?.app ?? null,
          readsOnly: request?.commandReadsOnly ?? null,
        },
      },
      decide,
      // A refusal is the gateway's own answer that it approved nothing.
      // Any other failure may have approved it, and its row stands.
      {
        failClosed: true,
        changedNothing: (err) => err instanceof ServiceError,
      },
    );
  } else {
    await decide();
  }
  return {
    id: approvalId,
    vaultId: input.vaultId,
    status: decision === "deny" ? "denied" : "approved",
  };
};
