import type { ActivityRow } from "@/lib/api/v2-activity";
import type { AgentSessionSummary } from "@/lib/api/v2-agent-sessions";

/**
 * The live bar's rules: which new session is the one the person just
 * started outside the dashboard, and whether it has made a call that
 * used a service. Only labels and ids, read from the API: a match is a
 * hint on screen and decides nothing.
 */

/** What started the session the bar waits for, and where it runs. */
export interface ArrivalMatch {
  /** A person's signed-in device (`onecli run`, `onecli sessions
   *  create`), or a machine's auth key. */
  starter: "device" | "machine";
  /** The `provider` label it sends. Null: any, or none. */
  provider: string | null;
  /** The machine that starts it, by name: the one Create auth key makes.
   *  Its code may send no `provider` label. Null: any. */
  machineName: string | null;
}

/** The sessions there were when the bar started to wait. */
export interface Baseline {
  ids: ReadonlySet<string>;
  /** When the newest of them was made, in ms. Null: there were none. */
  newestAt: number | null;
}

export const baselineOf = (
  rows: readonly Pick<AgentSessionSummary, "id" | "createdAt">[],
): Baseline => {
  const times = rows
    .map((row) => Date.parse(row.createdAt))
    .filter((time) => !Number.isNaN(time));
  return {
    ids: new Set(rows.map((row) => row.id)),
    newestAt: times.length > 0 ? Math.max(...times) : null,
  };
};

/**
 * The newest session that was not there at `baseline` and matches. The
 * baseline's own clock is the API's, so a browser's clock never moves it.
 * `mine`: the person's own devices. Another member's device may start a
 * session on the vault too, and only the person's counts. Null: any
 * device (the list could not be read).
 */
export const arrivedSession = <
  T extends Pick<AgentSessionSummary, "id" | "createdAt" | "provider"> & {
    startedBy: Pick<AgentSessionSummary["startedBy"], "identity">;
  },
>(
  rows: readonly T[],
  baseline: Baseline,
  match: ArrivalMatch,
  mine: ReadonlySet<string> | null = null,
): T | null =>
  rows.find((row) => {
    if (baseline.ids.has(row.id)) return false;
    const at = Date.parse(row.createdAt);
    if (baseline.newestAt !== null && !(at >= baseline.newestAt)) return false;
    const identity = row.startedBy.identity;
    if (identity?.kind !== match.starter) return false;
    if (match.machineName !== null && identity.name !== match.machineName)
      return false;
    if (mine !== null && identity.kind === "device" && !mine.has(identity.id))
      return false;
    return match.provider === null || row.provider === match.provider;
  }) ?? null;

/** What a session's requests show so far. */
export interface FirstCall {
  /** It has made a request through the gateway. */
  called: boolean;
  /** The first service the gateway added a credential for, by id. Null:
   *  none yet. */
  serviceId: string | null;
}

/** From a page of a session's requests, newest first. A call a person
 *  approved keeps the result "approval" once it went out, so it counts
 *  as an allowed one does. Only a call that went out carries the services
 *  it used: a held or refused one has none. */
export const firstCallOf = (
  rows: readonly Pick<ActivityRow, "result" | "serviceIds">[],
): FirstCall => {
  const credited = rows
    .filter(
      (row) =>
        (row.result === "allowed" || row.result === "approval") &&
        row.serviceIds.length > 0,
    )
    .at(-1);
  return {
    called: rows.length > 0,
    serviceId: credited?.serviceIds[0] ?? null,
  };
};

/**
 * Where the live bar is: waiting for the session, connected (it is there,
 * or it has called), working (a credential was added), or resting (the
 * dialog stopped asking after a while left alone).
 */
export type LivePhase = "waiting" | "connected" | "works" | "resting";

export const livePhase = ({
  connected,
  credited,
  watching,
}: {
  connected: boolean;
  credited: boolean;
  watching: boolean;
}): LivePhase => {
  if (credited) return "works";
  if (connected) return "connected";
  return watching ? "waiting" : "resting";
};
