/** The session page's tabs, in order. The first is the default. */
export const SESSION_TABS = ["services", "asked", "activity"] as const;
export type SessionTab = (typeof SESSION_TABS)[number];

/** Each tab's word, in the bar and in its loading skeleton. */
export const SESSION_TAB_WORDS: Record<SessionTab, string> = {
  services: "Services",
  asked: "Asked for",
  activity: "Activity",
};

/**
 * Reads `?tab=`: an unknown or missing value is the first tab. A link that
 * names a request (`?request=`) and no tab opens on what the session asked
 * for, where that request is.
 */
export const sessionTabFrom = (
  tab: string | null,
  request: string | null = null,
): SessionTab =>
  SESSION_TABS.find((known) => known === tab) ??
  (request ? "asked" : SESSION_TABS[0]);
