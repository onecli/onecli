"use client";

import { useLocalStorage } from "@/hooks/use-local-storage";

/**
 * Whether the sidebar's list of vaults is open, remembered in this browser.
 * Open unless the person closed it: the server draws it open, as a first
 * visit does.
 */
export const useVaultsOpen = (): [boolean, (open: boolean) => void] => {
  const [stored, store] = useLocalStorage("onecli:vaults-open");
  return [stored !== "0", (open) => store(open ? "1" : "0")];
};
