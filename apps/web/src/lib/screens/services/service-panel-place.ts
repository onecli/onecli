"use client";

import { usePathname, useSearchParams } from "next/navigation";
import {
  SERVICE_PANEL_PARAM,
  SERVICE_PANEL_TAB_PARAM,
  SERVICE_PANEL_TABS,
  SERVICE_RECONNECT_PARAM,
  type ServicePanelTab,
} from "@/lib/navigation";
import { pushUrl, replaceUrl } from "@/lib/shallow-url";

/** Each tab's word, on its bar and on the panel's loading bar. */
export const SERVICE_PANEL_TAB_WORDS: Record<ServicePanelTab, string> = {
  details: "Details",
  permissions: "Permissions",
};

/**
 * `pathname` with `current`'s params, and one service's panel open over the
 * page (`?open=`) on `tab`, or none. What the page under it shows (a kind's
 * tab, a page of the list) stays. A link's ask to reconnect is for the
 * opening it caused, so it goes whenever the panel's place is written.
 */
const withServicePanel = (
  pathname: string,
  current: URLSearchParams,
  serviceId: string | null,
  tab: ServicePanelTab = SERVICE_PANEL_TABS[0],
): string => {
  const query = new URLSearchParams(current);
  query.delete(SERVICE_RECONNECT_PARAM);
  query.delete(SERVICE_PANEL_TAB_PARAM);
  if (serviceId) {
    query.set(SERVICE_PANEL_PARAM, serviceId);
    if (tab !== SERVICE_PANEL_TABS[0]) query.set(SERVICE_PANEL_TAB_PARAM, tab);
  } else query.delete(SERVICE_PANEL_PARAM);
  const qs = query.toString();
  return qs ? `${pathname}?${qs}` : pathname;
};

/**
 * The service panel's place on the page it is over, read from the address:
 * the service shown (or null), its open tab, whether a link asked to
 * reconnect it, this page with a service's panel (`hrefOf`), and the ways
 * out of it.
 */
export const useServicePanel = () => {
  const pathname = usePathname();
  const params = useSearchParams();
  const serviceId = params.get(SERVICE_PANEL_PARAM) || null;
  const hrefOf = (id: string | null, tab?: ServicePanelTab) =>
    withServicePanel(pathname, new URLSearchParams(params), id, tab);
  return {
    serviceId,
    // The tab the panel opens on: the one the link named, or the first.
    tab:
      SERVICE_PANEL_TABS.find(
        (known) => known === params.get(SERVICE_PANEL_TAB_PARAM),
      ) ?? SERVICE_PANEL_TABS[0],
    reconnectAsked: params.get(SERVICE_RECONNECT_PARAM) === "1",
    hrefOf,
    // The open tab is the address's own, so a reload and a copied link
    // open the same one. A change of tab is no new history entry: Back
    // still closes the panel.
    showTab: (next: ServicePanelTab) => replaceUrl(hrefOf(serviceId, next)),
    /** Close: a new entry, so Back opens the panel again. */
    close: () => pushUrl(hrefOf(null)),
    /** The service is gone: Back must not open a panel of nothing. */
    leave: () => replaceUrl(hrefOf(null)),
  };
};
