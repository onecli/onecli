/** The panel's two tabs, in order: the first is open when it opens. */
export const SESSION_PANEL_TABS = ["activity", "services"] as const;
export type SessionPanelTab = (typeof SESSION_PANEL_TABS)[number];

/** Each tab's word, on its bar and on the panel's loading bar. */
export const SESSION_PANEL_TAB_WORDS: Record<SessionPanelTab, string> = {
  activity: "Activity",
  services: "Services",
};
