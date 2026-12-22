"use client";

import { usePathname, useSearchParams } from "next/navigation";
import { SESSION_PANEL_PARAM } from "@/lib/navigation";
import { LOG_PARAMS, logParam } from "@/lib/screens/activity/log-href";
import { pushUrl, replaceUrl } from "@/lib/shallow-url";
import {
  SESSION_PANEL_TABS,
  type SessionPanelTab,
} from "./session-panel-words";

/** The panel's log keeps its filters and page in the URL under this prefix
 *  (`logCursor`), apart from the list under the panel. */
export const SESSION_LOG_PREFIX = "log";

/** The tab a link opens the panel on (`?panel=services`). Unset: the
 *  first one, Activity. */
export const SESSION_PANEL_TAB_PARAM = "panel";

/** `href` (a panel's address) opening on `tab`. */
export const withSessionPanelTab = (
  href: string,
  tab: SessionPanelTab,
): string => {
  const [path = "", qs = ""] = href.split("?");
  const query = new URLSearchParams(qs);
  if (tab === SESSION_PANEL_TABS[0]) query.delete(SESSION_PANEL_TAB_PARAM);
  else query.set(SESSION_PANEL_TAB_PARAM, tab);
  const out = query.toString();
  return out ? `${path}?${out}` : path;
};

/**
 * `pathname` with `current`'s params, and one session's panel open over the
 * page (`?open=`), or none. What the page under it shows (a tab, a search,
 * a filter, a page of a list) stays. A panel starts at its log's first
 * page, with no filter and no marked request of the last panel's, and on
 * its first tab.
 */
export const withSessionPanel = (
  pathname: string,
  current: URLSearchParams,
  sessionId: string | null,
): string => {
  const query = new URLSearchParams(current);
  for (const key of LOG_PARAMS) query.delete(logParam(key, SESSION_LOG_PREFIX));
  query.delete(SESSION_PANEL_TAB_PARAM);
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
    // The tab the panel opens on: the one the link named, or the first.
    tab:
      SESSION_PANEL_TABS.find(
        (known) => known === params.get(SESSION_PANEL_TAB_PARAM),
      ) ?? SESSION_PANEL_TABS[0],
    hrefOf,
    // The open tab is the address's own, so the panel can never show a
    // tab the link that opened it did not name. A change of tab is no new
    // history entry: Back still closes the panel.
    showTab: (next: SessionPanelTab) => {
      const qs = params.toString();
      replaceUrl(
        withSessionPanelTab(qs ? `${pathname}?${qs}` : pathname, next),
      );
    },
    close: () => pushUrl(hrefOf(null)),
  };
};
