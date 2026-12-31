"use client";

import { useState } from "react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@onecli/ui/components/tooltip";
import { cn } from "@onecli/ui/lib/utils";
import type { Service } from "@/lib/api/v2-services";
import { InPlaceLink } from "@/lib/components/in-place-link";
import { TOOLTIP_REST_MS } from "@/lib/components/tooltip-rest";
import { AccessWord } from "./access-word";
import { accessWords } from "./access-words";
import { ACCESS_PAIR_CLASS } from "./permission-access-skeleton";

export type PermissionAccessProps = {
  service: Pick<Service, "name" | "permissionSummary">;
} & (
  | {
      /** The service's panel on Permissions, where a click goes. */
      href: string;
      onOpen?: never;
    }
  | {
      href?: never;
      /** Opens the permissions where they have no address of their own.
       *  Given the button, to take the keyboard back after. */
      onOpen: (opener: HTMLElement) => void;
    }
);

const PAIR_CLASS = cn(
  ACCESS_PAIR_CLASS,
  "hover:bg-muted focus-visible:ring-ring -mx-2 px-2 py-1.5 text-sm transition-colors outline-none focus-visible:ring-2",
);

/**
 * What agents may do with a service, in a list row: Read and Write, each
 * with its mark, as one target that opens the service's permissions. The
 * marks are said in words at the end of the target's name, which starts
 * with the words on screen so voice control finds it. A split side's bar
 * tells its levels apart by colour alone, and the mark of a missing
 * permission does not say what is wrong, so a pair that has either says the
 * same words in a tooltip. A pair with none has marks enough, and no
 * tooltip.
 * In a narrow table (its card is the `@container`) Write goes under Read,
 * as the kind goes under the name, and leaves the name its room.
 */
export const PermissionAccess = ({
  service,
  href,
  onOpen,
}: PermissionAccessProps) => {
  const { read, write, text } = accessWords(service.permissionSummary);
  const explained = [read, write].some(
    ({ access, mix }) => mix !== null || access === "missing",
  );
  const [open, setOpen] = useState(false);
  // Only such a pair is ever open. Cleared here and not only hidden, or a
  // pair left while plain would open by itself when a refresh splits it.
  if (open && !explained) setOpen(false);
  const label = `Read, write permissions of ${service.name}: ${text}`;
  const pair = (
    <>
      {/* The space is not drawn. It keeps the two words apart when the
          text is read out of the page, as the name says them. */}
      <AccessWord word="Read" side={read} />{" "}
      <AccessWord word="Write" side={write} />
    </>
  );
  return (
    // Around every pair, and open only on one with more to say: a pair that
    // becomes split in its panel stays the element the keyboard goes back to.
    <Tooltip open={open} onOpenChange={setOpen} delayDuration={TOOLTIP_REST_MS}>
      {/* No description: the name says the tooltip's words already. */}
      <TooltipTrigger asChild aria-describedby={undefined}>
        {href === undefined ? (
          <button
            type="button"
            aria-label={label}
            className={PAIR_CLASS}
            onClick={(event) => onOpen(event.currentTarget)}
          >
            {pair}
          </button>
        ) : (
          <InPlaceLink href={href} aria-label={label} className={PAIR_CLASS}>
            {pair}
          </InPlaceLink>
        )}
      </TooltipTrigger>
      <TooltipContent className="max-w-80">{text}</TooltipContent>
    </Tooltip>
  );
};
