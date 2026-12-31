"use client";

import Link from "next/link";
import {
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@onecli/ui/components/sidebar";
import { cn } from "@onecli/ui/lib/utils";
import { AttentionMark } from "@/lib/components/attention-mark";
import { TOUCH_ROW_CLASS } from "@/lib/components/touch-target-classes";
import { NavLinkLabel } from "@/lib/dashboard/shell/nav-link-label";
import { useNavIconLoop } from "@/lib/dashboard/shell/use-nav-icon-loop";
import type { ScreensNavRow } from "./screens-nav";

export interface ScreensNavLinkProps {
  row: ScreensNavRow;
  active: boolean;
  /**
   * What `aria-current` says on an active row. "page": the row's own page,
   * or one with no row of its own. "true": a page that has its own link
   * under this row (a vault in the list), which is the one marked "page".
   */
  current?: "page" | "true";
  /** Something under this row needs the person: a small orange square at
   *  the row's end, with these words for a screen reader. */
  attention?: string;
  /** What sits in the row beside and under its link: a fold button and
   *  the list it folds. */
  children?: React.ReactNode;
}

/**
 * One row of the sidebar. Collapsed to icons, its title is the
 * tooltip. Hovering plays the icon's loop, where the icon has one. A tap
 * closes the sidebar's sheet on a small screen: the page it opened is
 * behind it.
 */
export const ScreensNavLink = ({
  row,
  active,
  current = "page",
  attention,
  children,
}: ScreensNavLinkProps) => {
  const hover = useNavIconLoop(row.icon);
  const { setOpenMobile } = useSidebar();
  return (
    <SidebarMenuItem>
      <SidebarMenuButton
        asChild
        isActive={active}
        tooltip={row.title}
        className={cn(TOUCH_ROW_CLASS, attention && "relative")}
      >
        <Link
          href={row.href}
          aria-current={active ? current : undefined}
          onClick={() => setOpenMobile(false)}
          {...hover?.rowProps}
        >
          <NavLinkLabel
            icon={row.icon}
            title={row.title}
            iconRef={hover?.svgRef}
            mark={
              attention ? (
                <>
                  {/* Folded to icons the row has room for the icon
                      only: the square sits on its corner. */}
                  <AttentionMark className="ml-auto group-data-[collapsible=icon]:absolute group-data-[collapsible=icon]:top-1 group-data-[collapsible=icon]:right-1" />
                  <span className="sr-only">, {attention}</span>
                </>
              ) : undefined
            }
          />
        </Link>
      </SidebarMenuButton>
      {children}
    </SidebarMenuItem>
  );
};
