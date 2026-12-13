/**
 * The words of a vault's Access page, kept apart from the components so
 * they can be tested without drawing anything.
 */

/** The page's title and the one line under it. */
export const ACCESS_TITLE = "Access";
export const ACCESS_INTRO =
  "Who can use this vault: people, and the machines that start agent sessions on it.";

/** The tabs, by their `?tab=` value. */
export const ACCESS_TAB_WORDS = {
  users: "Users",
  machines: "Machines",
  groups: "Groups",
} as const;

/** What a person's role in the organization gives them on every vault. */
export const ORG_ROLE_WAY = {
  owner: "Owner of the organization",
  admin: "Admin of the organization",
} as const;

/** A share of their own, and the managing kind of it. */
export const SHARED_WAY = "Shared with them";
export const CAN_MANAGE_WAY = "can manage";

/** A share through a group. */
export const throughGroupWay = (group: string): string => `Through ${group}`;

/** What a member who does not manage the vault reads on the Users tab. */
export const USERS_MANAGERS_ONLY =
  "Only the vault's managers see who can use it.";

/** What the Groups tab reads to a member who does not manage the vault. */
export const GROUPS_MANAGERS_ONLY =
  "Only the vault's managers see which groups it is shared with.";
