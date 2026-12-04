/** The agent page's tabs, in order. The first is the default. */
export const AGENT_TABS = ["permissions", "activity"] as const;
export type AgentTab = (typeof AGENT_TABS)[number];

/** Each agent tab's word, in the bar and in its loading skeleton. */
export const AGENT_TAB_WORDS: Record<AgentTab, string> = {
  permissions: "Permissions",
  activity: "Activity",
};

/** Beside the bar on Permissions, and in its loading skeleton: on a
 *  phone it takes a line of its own, so the skeleton keeps that line. */
export const PERMISSIONS_HINT = "Open an item to change what it allows";
