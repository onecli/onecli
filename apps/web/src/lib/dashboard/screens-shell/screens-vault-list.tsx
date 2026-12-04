"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Ellipsis } from "lucide-react";
import {
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  useSidebar,
} from "@onecli/ui/components/sidebar";
import { Skeleton } from "@onecli/ui/components/skeleton";
import { useMe } from "@/hooks/use-me";
import { useVaultIntent } from "@/hooks/use-vault-intent";
import { usePersonalVault, useVault, useVaults } from "@/hooks/use-vaults";
import { VaultTile } from "@/lib/screens/vaults/vault-tile";
import {
  screenPath,
  screensOrgId,
  screensVaultId,
  vaultPath,
} from "@/lib/navigation";
import { sidebarVaults } from "./sidebar-vaults";

export interface ScreensVaultListProps {
  orgId: string;
  /** The id the Vaults row's fold button names in `aria-controls`. */
  id: string;
}

/**
 * The person's vaults, under the Vaults row: a few, in a steady order
 * (`sidebarVaults`), so a person in many vaults keeps the rest of the
 * sidebar in view. Their personal vault comes first and the open vault is
 * always there. With more vaults than that, the last row, "All vaults",
 * leads to the Vaults page and its search. The rows come from the first
 * page of the same list the Vaults page shows (one cached read for both).
 *
 * It asks only once `/v2/me` has said the URL's organization is the
 * person's: for a stranger the page shows "Not found", and the list must
 * not ask for that organization's vaults at all.
 */
export const ScreensVaultList = ({ orgId, id }: ScreensVaultListProps) => {
  const pathname = usePathname();
  const { setOpenMobile } = useSidebar();
  const me = useMe();
  // The list's read is scoped by the URL's organization (the API client
  // names it from the path). Off an org URL (`/account`) the path names
  // none, so the read names the row's organization itself: the list stays
  // open there, as everywhere else.
  const onOrgPage = screensOrgId(pathname) === orgId;
  const mine = me.data?.organizations.some((org) => org.id === orgId) ?? false;
  const readOrg = onOrgPage ? undefined : orgId;
  const vaults = useVaults("", null, { enabled: mine, orgId: readOrg });
  const page = vaults.data?.data;
  const morePages = Boolean(vaults.data?.nextCursor);
  // A first page without the personal vault, and more pages after it: the
  // person joined a large organization late. Their vault is read on its
  // own, so it still comes first.
  const personalElsewhere =
    page !== undefined && morePages && !page.some((v) => v.personal);
  const personal = usePersonalVault({
    enabled: mine && personalElsewhere,
    orgId: readOrg,
  });
  const currentId = screensVaultId(pathname);
  const known = [...(page ?? []), ...(personal.data ? [personal.data] : [])];
  const currentRow =
    currentId === null ? undefined : known.find((v) => v.id === currentId);
  // An open vault past the first page: the vault page's own read (the same
  // cache entry), so the sidebar still marks where the person is.
  const currentVault = useVault(currentId ?? "", {
    enabled:
      mine &&
      onOrgPage &&
      page !== undefined &&
      currentId !== null &&
      !currentRow,
  });
  // Off an org page the API client names no organization, so a read
  // started there would be the wrong one: intent only where it is right.
  const intent = useVaultIntent();

  // A failed read leaves the row without its list. The Vaults page, one
  // click away, shows the failure and a retry.
  if (!mine || vaults.isError) return null;

  // Until the personal vault read on its own is in, the skeleton stays:
  // the rows would otherwise move down when it lands on top.
  const loading =
    page === undefined || (personalElsewhere && personal.isLoading);
  const { rows, more } = loading
    ? { rows: [], more: false }
    : sidebarVaults({
        page,
        morePages,
        personal: personal.data,
        current: currentRow ?? currentVault.data,
      });

  return (
    <SidebarMenuSub
      id={id}
      aria-label="Your vaults"
      className="border-l-0 px-0"
    >
      {loading ? (
        <SidebarMenuSubItem aria-busy="true">
          <span className="sr-only">Loading vaults</span>
          <Skeleton className="mx-2 my-1.5 h-4 w-24" />
        </SidebarMenuSubItem>
      ) : (
        <>
          {rows.map((vault) => (
            <SidebarMenuSubItem key={vault.id}>
              <SidebarMenuSubButton asChild isActive={vault.id === currentId}>
                <Link
                  href={vaultPath(orgId, vault.id)}
                  aria-current={vault.id === currentId ? "page" : undefined}
                  onClick={() => setOpenMobile(false)}
                  {...(onOrgPage ? intent(vault.id) : {})}
                >
                  <VaultTile
                    name={vault.name}
                    personal={vault.personal}
                    logoUrl={vault.logoUrl}
                    size="sm"
                  />
                  <span>{vault.name}</span>
                </Link>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ))}
          {more ? (
            <SidebarMenuSubItem>
              <SidebarMenuSubButton asChild className="text-muted-foreground">
                <Link
                  href={screenPath(orgId, "vaults")}
                  onClick={() => setOpenMobile(false)}
                >
                  {/* In the tiles' column, so the words line up with the
                      vault names above, and quieter than a vault. */}
                  <span
                    aria-hidden="true"
                    className="flex size-5 shrink-0 items-center justify-center"
                  >
                    <Ellipsis className="size-4" />
                  </span>
                  <span>All vaults</span>
                </Link>
              </SidebarMenuSubButton>
            </SidebarMenuSubItem>
          ) : null}
        </>
      )}
    </SidebarMenuSub>
  );
};
