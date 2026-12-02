"use client";

import { useId } from "react";
import { usePathname } from "next/navigation";
import { ChevronDown } from "lucide-react";
import Link from "next/link";
import {
  SidebarMenuAction,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@onecli/ui/components/sidebar";
import { cn } from "@onecli/ui/lib/utils";
import { NavLinkLabel } from "@/lib/dashboard/shell/nav-link-label";
import { useNavIconLoop } from "@/lib/dashboard/shell/use-nav-icon-loop";
import { screensVaultId } from "@/lib/navigation";
import type { ScreensNavRow } from "./screens-nav";
import { ScreensVaultList } from "./screens-vault-list";
import { useVaultsOpen } from "./use-vaults-open";

export interface ScreensVaultsRowProps {
  orgId: string;
  row: ScreensNavRow;
  active: boolean;
}

/**
 * The sidebar's Vaults row: the link to the Vaults page, which also opens
 * the person's vaults under it; the chevron only shows whether they are
 * open. Closing is on the chevron alone, so a click on the word always
 * leads somewhere. Folded to icons, the sidebar hides the list (the
 * component does that itself).
 */
export const ScreensVaultsRow = ({
  orgId,
  row,
  active,
}: ScreensVaultsRowProps) => {
  const [open, setOpen] = useVaultsOpen();
  const listId = useId();
  const onVault = screensVaultId(usePathname()) !== null;
  const hover = useNavIconLoop(row.icon);
  const { setOpenMobile } = useSidebar();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        // On a vault's page, with the list open, the vault's own line below
        // is the current one: this row stays plain so only one line is lit.
        isActive={active && !(onVault && open)}
        tooltip={row.title}
      >
        <Link
          href={row.href}
          // On a vault's page the vault's own link below is the current page.
          aria-current={
            active ? (onVault && open ? "true" : "page") : undefined
          }
          onClick={() => {
            setOpen(true);
            setOpenMobile(false);
          }}
          {...hover?.rowProps}
        >
          <NavLinkLabel
            icon={row.icon}
            title={row.title}
            loop={hover?.loop}
            iconRef={hover?.svgRef}
          />
        </Link>
      </SidebarMenuButton>
      <SidebarMenuAction
        aria-label={open ? "Hide your vaults" : "Show your vaults"}
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        onClick={() => setOpen(!open)}
      >
        <ChevronDown
          aria-hidden="true"
          className={cn("transition-transform", !open && "-rotate-90")}
        />
      </SidebarMenuAction>
      {open ? <ScreensVaultList orgId={orgId} id={listId} /> : null}
    </SidebarMenuItem>
  );
};
