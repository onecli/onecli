"use client";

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
 * marks are said in words in a tooltip, and at the end of the target's
 * name, which starts with the words on screen so voice control finds it.
 * In a narrow table (its card is the `@container`) Write goes under Read,
 * as the kind goes under the name, and leaves the name its room.
 */
export const PermissionAccess = ({
  service,
  href,
  onOpen,
}: PermissionAccessProps) => {
  const { read, write, text } = accessWords(service.permissionSummary);
  const label = `Read and write permissions of ${service.name}: ${text}`;
  const pair = (
    <>
      <AccessWord word="Read" side={read} />
      <AccessWord word="Write" side={write} />
    </>
  );
  return (
    <Tooltip delayDuration={TOOLTIP_REST_MS}>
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
