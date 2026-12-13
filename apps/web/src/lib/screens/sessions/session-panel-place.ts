"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { SESSION_PANEL_PARAM } from "@/lib/navigation";
import { LOG_PARAMS, logParam } from "@/lib/screens/activity/log-href";
import { pushUrl } from "@/lib/shallow-url";

/** The panel's log keeps its filters and page in the URL under this prefix
 *  (`logCursor`), apart from the list under the panel. */
export const SESSION_LOG_PREFIX = "log";

/**
 * `pathname` with `current`'s params, and one session's panel open over the
 * page (`?open=`), or none. What the page under it shows (a tab, a search,
 * a filter, a page of a list) stays. A panel starts at its log's first
 * page, with no filter and no marked request of the last panel's.
 */
export const withSessionPanel = (
  pathname: string,
  current: URLSearchParams,
  sessionId: string | null,
): string => {
  const query = new URLSearchParams(current);
  for (const key of LOG_PARAMS) query.delete(logParam(key, SESSION_LOG_PREFIX));
  if (sessionId) query.set(SESSION_PANEL_PARAM, sessionId);
  else query.delete(SESSION_PANEL_PARAM);
  const qs = query.toString();
  return qs ? `${pathname}?${qs}` : pathname;
};

/**
 * The session panel's place on the page it is over, read from the address:
 * the session shown (or null), the request a link named, this page with
 * another session's panel (`hrefOf`), and Close, which moves the address in
 * place so Back opens the panel again.
 */
export const useSessionPanel = () => {
  const pathname = usePathname();
  const params = useSearchParams();
  const hrefOf = (sessionId: string | null) =>
    withSessionPanel(pathname, new URLSearchParams(params), sessionId);
  return {
    sessionId: params.get(SESSION_PANEL_PARAM) || null,
    hrefOf,
    close: () => pushUrl(hrefOf(null)),
  };
};
