"use client";

import { useRef } from "react";
import { MoreHorizontal, Pause, Play, Trash2 } from "lucide-react";
import { Button } from "@onecli/ui/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@onecli/ui/components/dropdown-menu";
import { toast } from "sonner";
import { useChangeIdentity } from "@/hooks/use-identities";
import type { Identity } from "@/lib/api/v2-identities";
import { changeIdentityProblem } from "./identity-words";

export interface ComputerRowMenuProps {
  computer: Pick<Identity, "id" | "kind" | "name" | "paused">;
  /** Each is given the menu's own button: the dialog that opens next
   *  gives the keyboard back to it when it closes. */
  onPause: (opener: HTMLElement | null) => void;
  onRemove: (opener: HTMLElement | null) => void;
}

/**
 * Red text on the menu's plain focus fill: the menu's own destructive
 * variant tints the row, which fails AA (see `VaultRowMenu`).
 */
const DESTRUCTIVE_ROW =
  "text-destructive focus:text-destructive [&_svg]:!text-destructive";

/**
 * A computer's "more actions" menu: Pause or Turn on, and Remove. Turn on
 * asks nothing first and runs here, one call per row, so two rows turned on
 * at once each wait for their own answer.
 */
export const ComputerRowMenu = ({
  computer,
  onPause,
  onRemove,
}: ComputerRowMenuProps) => {
  const button = useRef<HTMLButtonElement>(null);
  const turnOn = useChangeIdentity();
  const turningOn = turnOn.isPending;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          ref={button}
          variant="ghost"
          size="icon-sm"
          aria-label={`More actions for ${computer.name}`}
          loading={turningOn}
        >
          {turningOn ? null : <MoreHorizontal aria-hidden="true" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {computer.paused ? (
          <DropdownMenuItem
            onSelect={() =>
              turnOn.mutate(
                { identity: computer, change: { paused: false } },
                {
                  // No dialog asks first, so a refusal has no dialog to show in.
                  onError: (error) =>
                    toast.error(changeIdentityProblem(error, computer).message),
                },
              )
            }
          >
            <Play aria-hidden="true" />
            Turn on
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem onSelect={() => onPause(button.current)}>
            <Pause aria-hidden="true" />
            Pause
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          className={DESTRUCTIVE_ROW}
          onSelect={() => onRemove(button.current)}
        >
          <Trash2 aria-hidden="true" />
          Remove
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
};
