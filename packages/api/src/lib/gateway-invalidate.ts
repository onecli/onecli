import { GATEWAY_INTERNAL_SECRET } from "./env";
import {
  INTERNAL_SECRET_HEADER,
  INTERNAL_SECRET_MIN_LENGTH,
  gatewayDoor,
} from "./gateway-door";
import { logger } from "./logger";

/**
 * How long a flush may hold its caller. The flushes below resolve once the
 * gateway answered (or this ran out), and never reject: a gateway that is
 * down or slow must not fail, or stall, the write that triggered the flush.
 * Its cache then expires on its own TTL.
 */
const FLUSH_TIMEOUT_MS = 2_000;

/** What a write changed: one workspace, or everything of an organization. */
export type FlushScope =
  | { readonly workspaceId: string }
  | { readonly organizationId: string };

/**
 * The boot check, next to `warnIfCredentialHashingOff`. A secret that is set
 * but too short leaves the gateway's door shut, and the door is the only way
 * the api reaches the gateway: no flush lands and no approval can be decided
 * from the dashboard. One line so the operator can see why, and never the
 * value or its length. It never refuses to start.
 */
export const warnIfInternalSecretTooShort = (log: {
  warn: (message: string) => void;
}): void => {
  const secret = GATEWAY_INTERNAL_SECRET.trim();
  if (!secret || secret.length >= INTERNAL_SECRET_MIN_LENGTH) return;
  log.warn(
    `GATEWAY_INTERNAL_SECRET is shorter than ${String(INTERNAL_SECRET_MIN_LENGTH)} characters: the gateway refuses it, so cache flushes are skipped (a change reaches agents when the gateway's cache expires) and approvals cannot be decided from the dashboard until it is longer. Give the api and the gateway the same value. Generate one with: head -c 32 /dev/urandom | base64`,
  );
};

/**
 * Ask the gateway to flush through its door for the api
 * (`POST /internal/cache/invalidate`). The api proves itself with
 * `GATEWAY_INTERNAL_SECRET` and names the scope. Nothing of the person who
 * made the write is sent. A failure is logged with the scope's id and a
 * status only.
 *
 * - `done`: the gateway confirmed.
 * - `unset`: no address the secret may go to, no secret, or a secret the
 *   gateway would refuse for being under `INTERNAL_SECRET_MIN_LENGTH`.
 * - `refused`: the gateway answered, and not with a yes (an older gateway
 *   with no such route, another secret, or a redirect).
 * - `unreachable`: no answer at all (a timeout, a refused connection).
 *
 * A redirect is never followed: `fetch` would carry the secret's header to
 * wherever the answer points, and the secret may go to this address only.
 */
type DoorResult = "done" | "unset" | "refused" | "unreachable";

const flushThroughPrivateDoor = async (
  scope: FlushScope,
): Promise<DoorResult> => {
  const door = gatewayDoor();
  // Not a failure: the door is not set up here.
  if (!door) return "unset";
  const body =
    "workspaceId" in scope
      ? { workspaceIds: [scope.workspaceId] }
      : { organizationId: scope.organizationId };
  try {
    const res = await fetch(`${door.origin}/internal/cache/invalidate`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [INTERNAL_SECRET_HEADER]: door.secret,
      },
      body: JSON.stringify(body),
      redirect: "manual",
      signal: AbortSignal.timeout(FLUSH_TIMEOUT_MS),
    });
    if (res.ok) return "done";
    logger.warn(
      { ...scope, status: res.status },
      "gateway cache flush was refused",
    );
    return "refused";
  } catch (err) {
    logger.warn(
      { ...scope, reason: err instanceof Error ? err.name : "unknown" },
      "gateway cache flush did not reach the gateway",
    );
    return "unreachable";
  }
};

/**
 * Flush the gateway's cache after a write, for the scope the write was
 * already checked against. The caller's own credential is never part of it:
 * this takes no request, so there is no header to forward.
 *
 * Goes through the gateway's door for the api, which is the only way. Where
 * the door is not set up, or the gateway did not confirm, the gateway keeps
 * what it cached until its TTL, and a line in the log says so: the write
 * itself succeeded. Resolves when the flush settled and never rejects.
 *
 * The gateway finds what to drop by reading the workspace's row, so a flush
 * for a workspace that is already deleted drops nothing: flush before the
 * delete.
 */
export const flushGatewayCache = async (scope: FlushScope): Promise<void> => {
  try {
    const door = await flushThroughPrivateDoor(scope);
    if (door === "unset") {
      logger.warn(scope, "gateway cache flush skipped: no way to reach it");
    }
  } catch {
    logger.warn(scope, "gateway cache flush skipped: it could not be sent");
  }
};

/**
 * A change to an agent's `access_profile_agents` row: made, moved to
 * another profile, or removed. The gateway caches each agent's connect
 * response, with its vault profile, under the vault's prefix, so flushing
 * the vault drops that agent's entries and its next request resolves the
 * new link. Resolves when the flush settled and never rejects.
 */
export const onAgentProfileChanged = (vaultId: string): Promise<void> =>
  flushGatewayCache({ workspaceId: vaultId });
