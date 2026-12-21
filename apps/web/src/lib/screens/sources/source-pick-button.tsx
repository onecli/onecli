"use client";

import { ChevronDown, KeyRound } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import { cn } from "@onecli/ui/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import type { VaultSource } from "@/lib/api/v2-sources";
import { SourcePickMark } from "./source-pick-mark";
import { sourceName } from "./source-providers";
import { pickTooltip } from "./source-words";

export interface SourcePickButtonProps {
  /** The connected sources the person may pick from. At least one. */
  sources: readonly VaultSource[];
  onChoose: (source: VaultSource) => void;
  disabled?: boolean;
}

/**
 * The square button at the end of a key's value field. One connected
 * source: its mark, which opens its picker. Several: a key and a chevron,
 * which list them. The tooltip names them.
 */
export const SourcePickButton = ({
  sources,
  onChoose,
  disabled = false,
}: SourcePickButtonProps) => {
  const words = pickTooltip(sources.map((source) => source.provider));
  const only = sources.length === 1 ? sources[0] : undefined;

  const button = (
    <Button
      type="button"
      variant="outline"
      size={only ? "icon" : "default"}
      aria-label={words}
      disabled={disabled}
      onClick={only ? () => onChoose(only) : undefined}
      // As tall as the field it ends, whatever its height.
      className={cn(
        "h-auto shrink-0 self-stretch",
        only ? "aspect-square" : "gap-1 px-2",
      )}
    >
      {only ? (
        <SourcePickMark provider={only.provider} />
      ) : (
        <>
          <KeyRound aria-hidden="true" />
          <ChevronDown aria-hidden="true" className="size-3" />
        </>
      )}
    </Button>
  );

  if (only) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>{button}</TooltipTrigger>
        <TooltipContent>{words}</TooltipContent>
      </Tooltip>
    );
  }

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>{words}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end">
        {sources.map((source) => (
          <DropdownMenuItem key={source.id} onSelect={() => onChoose(source)}>
            <SourcePickMark provider={source.provider} />
            {sourceName(source.provider)}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
