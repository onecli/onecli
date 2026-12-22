"use client";

import type { LucideIcon } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  SidebarMenuButton,
  SidebarMenuItem,
} from "@onecli/ui/components/sidebar";
import { cn } from "@onecli/ui/lib/utils";
import { TOUCH_ROW_CLASS } from "@/lib/components/touch-target-classes";
import { LoopIcon } from "@/lib/dashboard/shell/loop-icon";
import { useNavIconLoop } from "@/lib/dashboard/shell/use-nav-icon-loop";

export type ScreensHelpLinkProps = {
  title: string;
  icon: LucideIcon;
  /** Folded to icons: a menu row with its name in a tooltip. */
  folded: boolean;
} & ({ href: string; onClick?: never } | { onClick: () => void; href?: never });

/**
 * Docs (a link, in a new tab) or Help (a button, opening the dialog).
 * Hovering plays its icon's loop.
 */
export const ScreensHelpLink = ({
  title,
  href,
  onClick,
  icon,
  folded,
}: ScreensHelpLinkProps) => {
  const hover = useNavIconLoop(icon);
  const inner = (
    <>
      <LoopIcon icon={icon} hover={hover} />
      {folded ? <span>{title}</span> : title}
    </>
  );
  const link = href ? (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label={`${title}, opens in a new tab`}
      {...hover?.rowProps}
    >
      {inner}
    </a>
  ) : (
    <button type="button" onClick={onClick} {...hover?.rowProps}>
      {inner}
    </button>
  );
  return folded ? (
    <SidebarMenuItem>
      <SidebarMenuButton asChild tooltip={title} className={TOUCH_ROW_CLASS}>
        {link}
      </SidebarMenuButton>
    </SidebarMenuItem>
  ) : (
    // The sidebar's own hairline, not the darker field border.
    <Button
      variant="outline"
      size="sm"
      className={cn("border-border", TOUCH_ROW_CLASS)}
      asChild
    >
      {link}
    </Button>
  );
};
