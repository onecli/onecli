"use client";

import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { TOOLTIP_REST_MS } from "./tooltip-rest";

export interface PictureTipProps {
  /** What the picture says (`pictureProps`). Unset: no tooltip. */
  label?: string;
  /** The picture: one element that takes the pointer. */
  children: React.ReactElement;
}

/**
 * A labelled picture's label on hover, in the app's tooltip. A screen
 * reader has it already, as the picture's name.
 */
export const PictureTip = ({ label, children }: PictureTipProps) =>
  label ? (
    <Tooltip delayDuration={TOOLTIP_REST_MS}>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  ) : (
    children
  );
