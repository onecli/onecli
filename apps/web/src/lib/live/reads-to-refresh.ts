import {
  matchQuery,
  type Query,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import type { QueryKeys } from "@/lib/api/keys";
import type { ChangeNotice } from "@/lib/api/v2-changes";

/**
 * Which reads a change notice makes stale: the one place that says it. A
 * screen that draws requests, or a number counted from them, needs no code
 * of its own to stay live. It needs its key in this file.
 *
 * Only reads on screen are fetched again. The rest are marked stale and
 * read when they next show.
 */

type V2Keys = QueryKeys["v2"];

/** Every read that shows requests, or a number counted from them. */
const requestReads = (keys: V2Keys): QueryKey[] => [
  // The log's pages, of one vault or of all.
  keys.activity.root(),
  // Requests today, the charts and the counts by vault and session.
  keys.usage.summaries(),
  // A session list's request counts and last use.
  keys.agentSessions.root(),
  // The waiting box and the bell: a held call is a request too.
  keys.approvals.root(),
  // A vault card's "last used".
  keys.vaults.lists(),
  // Whether one of a vault's apps needs a new sign-in. A request is what
  // finds that out: its provider refuses the saved one.
  keys.vaults.details(),
];

/**
 * The vault whose apps `query` reads, for the notice that names the ones to
 * sign in to again. null: it is another read. The rest of a vault's service
 * list is not asked again for a request.
 */
const vaultOfAppsRead = (keys: V2Keys, query: Query): string | null => {
  const vault = query.queryKey[keys.services.lists().length];
  return typeof vault === "string" &&
    matchQuery({ queryKey: keys.services.everyApp(vault), exact: true }, query)
    ? vault
    : null;
};

/** Any of those reads, whatever its vault. */
const everyRequestRead = (keys: V2Keys) => {
  const reads = requestReads(keys);
  return (query: Query) =>
    vaultOfAppsRead(keys, query) !== null ||
    reads.some((queryKey) => matchQuery({ queryKey }, query));
};

/** Match a batch in one cache pass, even if a hundred vaults changed. */
const vaultReads = (keys: V2Keys, vaultIds: readonly string[]) => {
  const changed = new Set(vaultIds);
  // Each of these prefixes ends in the vault id (null for all vaults).
  const lists = [
    keys.activity.vaultLists(null),
    keys.approvals.list(null),
    keys.usage.vaultSummaries(null),
    keys.agentSessions.vaultLists(null),
    keys.vaults.detail(""),
  ].map((key) => key.slice(0, -1));
  const details = keys.agentSessions.details();
  const cards = keys.vaults.lists();
  return (query: Query) => {
    if (matchQuery({ queryKey: cards }, query)) return true;
    const apps = vaultOfAppsRead(keys, query);
    if (apps !== null) return changed.has(apps);
    if (matchQuery({ queryKey: details }, query)) {
      // The id is only in the answer. Include a detail still loading.
      const data = query.state.data;
      return (
        !data ||
        typeof data !== "object" ||
        !("vaultId" in data) ||
        (typeof data.vaultId === "string" && changed.has(data.vaultId))
      );
    }
    return lists.some((queryKey) => {
      if (!matchQuery({ queryKey }, query)) return false;
      const vault = query.queryKey[queryKey.length];
      return (
        vault === null || (typeof vault === "string" && changed.has(vault))
      );
    });
  };
};

// A slow read may span several notices. Let it finish, then ask once more
// rather than continually cancelling it or losing the last change.
const pending = new WeakSet<Promise<unknown>>();
const refresh = (client: QueryClient, predicate: (query: Query) => boolean) => {
  for (const query of client.getQueryCache().findAll({ predicate })) {
    const current = query.promise;
    if (!current || query.state.fetchStatus !== "fetching") continue;
    if (pending.has(current)) continue;
    pending.add(current);
    const after = () => {
      if (client.getQueryCache().get(query.queryHash) === query)
        void client.invalidateQueries(
          { queryKey: query.queryKey, exact: true },
          { cancelRefetch: false },
        );
    };
    void current.then(after, after);
  }
  void client.invalidateQueries({ predicate }, { cancelRefetch: false });
};

/**
 * Marks stale what a notice speaks of, and fetches again what is on screen:
 * the reads of an `activity` notice's vaults, or every one for a `resync`.
 *
 * A read already on its way is let finish and then made once more. It began
 * before the notice, so what it brings may be older than the change. That
 * holds for a stream's first notice too: a request can land after a loading
 * page read the log and before the stream was listening, and nothing else
 * would ever say so. The price is one more read of what is on screen each
 * time a stream opens, behind content that is already shown.
 */
export const refreshReads = (
  client: QueryClient,
  keys: QueryKeys,
  notice: ChangeNotice,
): void =>
  refresh(
    client,
    notice.event === "resync"
      ? everyRequestRead(keys.v2)
      : vaultReads(keys.v2, notice.vaultIds),
  );
