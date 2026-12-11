import { vaultGroupsPresent } from "@private/vault-share";
import { ACCESS_TABS, type AccessTab } from "@/lib/navigation";

/**
 * The Access tabs this build draws: Groups only where groups exist. Read
 * from client components only: the stand-in `@private/vault-share` is a
 * client module, so a server component would get a reference to its flag,
 * not the flag.
 */
export const SHOWN_ACCESS_TABS: readonly AccessTab[] = ACCESS_TABS.filter(
  (tab) => tab !== "groups" || vaultGroupsPresent,
);

export const isShownAccessTab = (value: string | null): value is AccessTab =>
  SHOWN_ACCESS_TABS.some((tab) => tab === value);
