/**
 * How far back "last seen" looks in request_logs. Bounded so the group-by
 * rides the (vault_id, created_at) index and never walks a busy vault's
 * whole history.
 */
export const LAST_SEEN_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
