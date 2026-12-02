"use client";

import { BookOpen } from "lucide-react";
import { SidebarMenu, useSidebar } from "@onecli/ui/components/sidebar";
import { HelpEntry } from "@private/help";
import { ScreensHelpLink } from "./screens-help-link";

/**
 * Docs and Help, side by side. Docs opens the docs in a new tab; Help is
 * the build's own (`@private/help`). Folded to icons (a wide screen only),
 * they stack as icon rows with their names in tooltips.
 */
export const ScreensHelpLinks = () => {
  const { state, isMobile } = useSidebar();
  const folded = state === "collapsed" && !isMobile;
  const links = (
    <>
      <ScreensHelpLink
        title="Docs"
        href="https://onecli.sh/docs"
        icon={BookOpen}
        folded={folded}
      />
      <HelpEntry folded={folded} />
    </>
  );
  return folded ? (
    <SidebarMenu>{links}</SidebarMenu>
  ) : (
    <div className="grid grid-cols-2 gap-2">{links}</div>
  );
};
