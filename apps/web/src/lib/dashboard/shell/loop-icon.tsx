"use client";

import type { LucideIcon } from "lucide-react";
import { cn } from "@onecli/ui/lib/utils";
import { NavIconExtras } from "./nav-icon-extras";
import type { NavIconHover } from "./use-nav-icon-loop";

export interface LoopIconProps {
  icon: LucideIcon;
  hover: NavIconHover | undefined;
  className?: string;
}

/** A Lucide icon wired to its row's hover loop, where it has one. */
export const LoopIcon = ({ icon: Icon, hover, className }: LoopIconProps) => (
  <Icon
    ref={hover?.svgRef}
    aria-hidden="true"
    className={cn("overflow-visible", className)}
  >
    {hover && <NavIconExtras loop={hover.loop} />}
  </Icon>
);
