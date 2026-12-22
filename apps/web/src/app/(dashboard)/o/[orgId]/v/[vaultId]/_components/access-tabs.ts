import { vaultGroupsPresent } from "@private/vault-share";
import { useSearchParams } from "next/navigation";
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

/** Where a vault's Access page stands: its open tab (`?tab=`, Users when
 *  unset or unknown) and the machines' page (`?cursor=`). The screen and
 *  the page read it here, so their reads cannot drift. */
export const useAccessPlace = (): {
  tab: AccessTab;
  cursor: string | null;
} => {
  const params = useSearchParams();
  const asked = params.get("tab");
  return {
    tab: isShownAccessTab(asked) ? asked : "users",
    cursor: params.get("cursor") || null,
  };
};
